import { localGit as runGitCommand } from './local-git.js';
import { verifiedRemote, type RemoteBinding } from '../agent-runtime/writer-fence.js';
import type { GitDeliverySource } from '../agent-runtime/git-delivery-tools.js';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { FULL_GIT_OID, resolveLinkedWorktreeGitCommonDir, runNetworkGitCommand } from '../git/git-exec.js';
import type { AgentPermissionState } from '../orchestration/agent-permissions.js';
import { HubHttpError } from './connection.js';
import { bundleResultRef, hasBundleCommit } from './git-bundle-sync.js';
import { inspectProjectMount, sameProjectPath, sameRepositoryIdentity, type ProjectMount } from './local-project-access.js';
import type { HubEntity } from './protocol.js';
import { discoverProject } from './project-identity.js';
import { initializeLocalCollaborationRepository, safePublicationError } from './repository-creation.js';
import { fetchResult, type RemoteSnapshot, verifyResultAncestry } from './remote-result-git.js';
import { pendingDelivery } from './peer-dispatch-state.js';
import { remotePermissionConstraint, workerIntentKey } from './remote-worker-host.js';
import type { CollaborationService } from './service.js';
import { assertOutgoingSupplement, controlOutgoingTask, outgoingError, outgoingTask } from './remote-task-view.js';

type ImportView = { status: 'importing' | 'imported' | 'failed'; branch?: string; error?: string };
type ImportEntry = {
  key: string; attempts: number; view: ImportView; job?: Promise<void>; retry?: NodeJS.Timeout;
  snapshot: RemoteSnapshot; paused?: boolean; receipt?: unknown;
  target: { revision?: number; path: string; commonDirectory: string; current(): boolean; validate(): Promise<void> };
};
class ResultTargetError extends Error {}
class ResultImportPaused extends Error {}

function reviewHandle(root: string, id: string, oid: string) {
  return createHash('sha256').update(JSON.stringify([root, id, oid])).digest('hex').slice(0, 20);
}

const importRetryDelays = [5_000, 15_000, 30_000];

interface RemotePlacement {
  origin?: string;
  memberId: string; deviceId: string; cwd: string; cli: string; name: string; brief: string;
  model: string | null; effort: string | null; permission: AgentPermissionState;
}

export class RemoteSwarmDispatch {
  private readonly stopTarget: () => void;
  private readonly unsubscribe: () => void;
  private readonly imports = new Map<string, ImportEntry>();
  private readonly bundleTargetErrors = new Map<string, { attempt: unknown; error: string }>();
  private closed = false;

  constructor(private readonly service: CollaborationService, readonly reviewRoot: string,
    private readonly enabled: () => boolean, private readonly onResultChanged?: () => void,
    private readonly reviewInUse?: (path: string) => boolean,
    private readonly confirmShare?: (path: string, device: string) => Promise<boolean>,
    private readonly networkGit = runNetworkGitCommand,
    private readonly confirmMerge?: (repo: string, target: string, branch: string, oid: string) => Promise<boolean>) {
    this.stopTarget = service.setBundleResultTarget(async (peer, spec) => {
      const task = outgoingTask(service, spec.taskId ?? '');
      if (!task || task.targetDeviceId !== peer || task.attemptId !== spec.attemptId ||
          task.projectId !== spec.projectId || task.baseCommit !== spec.base) return;
      const target = this.resultTarget(task, now => !now.stopRequested && !now.releaseRequested);
      const validate = async () => {
        try {
          await target.validate();
          if (this.bundleTargetErrors.get(task.id)?.attempt === task.attemptId) this.bundleTargetErrors.delete(task.id);
        } catch (error) {
          if (error instanceof ResultTargetError && outgoingTask(service, task.id)?.attemptId === task.attemptId) {
            this.bundleTargetErrors.set(task.id, { attempt: task.attemptId, error: error.message });
          }
          throw error;
        }
      };
      await validate();
      return { ...target, validate };
    });
    this.unsubscribe = service.subscribe(() => this.importResults());
    this.importResults();
  }

  private reviewPath(handle: string, create = false) {
    return this.service.configuration.storage?.path('reviews', handle, create) ?? join(this.reviewRoot, handle);
  }

  private resultTarget(task: HubEntity, accepts: (now: HubEntity) => boolean) {
    const account = this.service.getStatus().account;
    const projectId = String(task.projectId);
    const grant = this.service.configuration.getProjectGrant(projectId);
    const source = this.service.getDispatchSource?.(task.requestId);
    const mount = source ? source.mount : grant?.mount;
    const current = () => {
      const now = outgoingTask(this.service, task.id);
      const live = this.service.configuration.getProjectGrant(projectId);
      return !this.closed && grant?.authorized === true && live?.authorized === true &&
        live.revision === grant.revision && now !== undefined && now.attemptId === task.attemptId &&
        now.projectId === task.projectId && now.targetDeviceId === task.targetDeviceId && accepts(now);
    };
    const checkScope = () => {
      const status = this.service.getStatus();
      if (this.closed || (status.account && (status.account.ownerId !== account?.ownerId ||
          status.account.hubUrl !== account?.hubUrl)) || (status.deviceId && status.deviceId !== task.sourceDeviceId)) {
        throw new ResultTargetError('远端成果的协作账号或设备已变化。');
      }
      if (status.connected === false) throw new ResultImportPaused();
      if (!current()) throw new ResultTargetError('远端成果的项目授权或任务尝试已失效。');
    };
    const validate = async () => {
      checkScope();
      const project = this.service.getSnapshot()?.entities.project.find(row => row.id === projectId);
      if (!mount || !project || (source && source.projectId !== projectId)) {
        throw new ResultTargetError('远端成果的项目授权已失效或源目录无法确认。');
      }
      const actual = await inspectProjectMount(project, mount.path).catch(() => {
        throw new ResultTargetError('远端任务的发起目录不可用或仓库身份已变化。');
      });
      checkScope();
      if (!sameProjectPath(actual.path, mount.path) ||
          !sameProjectPath(actual.commonDirectory, mount.commonDirectory) ||
          !sameRepositoryIdentity(actual.repositoryIdentity, mount.repositoryIdentity) ||
          actual.canonicalUrl !== mount.canonicalUrl) {
        throw new ResultTargetError('远端任务的发起目录、仓库身份或授权已变化。');
      }
    };
    return { revision: grant?.revision, path: mount?.path ?? '', commonDirectory: mount?.commonDirectory ?? '', current, validate };
  }

  listDevices() {
    const status = this.service.getStatus();
    const snapshot = this.service.getSnapshot();
    const reason = !this.enabled() ? '未开启远端派发。' : !status.connected || !snapshot ? 'Hub 未连接。' : undefined;
    if (reason || !snapshot) return { devices: [], reason };
    const devices = snapshot.entities.device.flatMap(device => {
      if (device.id === status.deviceId || !device.online || device.revoked ||
          !this.service.supportsWorkstreamWorker(device.id)) return [];
      const slots = this.service.getPeerCapacity(device, snapshot.entities.task);
      if (!slots?.acceptingTasks || !Number.isFinite(slots.availableSlots) || !Number.isFinite(slots.maxSlots)) return [];
      const agents = Array.isArray(device.agents) ? device.agents
        .filter(agent => agent?.available === true && agent.agentId === 'codex')
        .map(agent => String(agent.agentId)) : [];
      return [{ deviceId: device.id, name: this.service.getDeviceMetricsName(device.id) ?? '远端设备',
        availableSlots: slots.availableSlots, maxSlots: slots.maxSlots, agents, transportPath: this.service.getPeerPath(device.id) }];
    });
    return { devices };
  }

  private currentRound(task: HubEntity) {
    if (this.closed || this.service.getStatus().connected === false || task.releaseRequested || task.deliveryError ||
        !(task.status === 'stopped' || (task.status === 'snapshot-ready' && !task.stopRequested))) return false;
    const followups = task.pendingFollowups as { delivered: boolean }[] | undefined;
    if (task.dispatchFailure || (task.status === 'stopped' && task.snapshotRound === undefined && followups?.length)) return false;
    if (followups?.some(row => !row.delivered) || (task.snapshotRound !== undefined &&
        task.snapshotRound !== (followups?.length ?? 0))) return false;
    try { this.service.assertRemotePermission?.(task.requestId); } catch { return false; }
    return true;
  }

  importStatus(taskId: string): ImportView | undefined {
    const task = outgoingTask(this.service, taskId);
    if (!task) return;
    const snapshot = (task.snapshots as RemoteSnapshot[] | undefined)?.at(-1);
    const entry = this.imports.get(taskId);
    if (entry && entry.key === JSON.stringify([task.attemptId, snapshot?.snapshotOid]) &&
        entry.receipt === task.snapshotReceiptId && this.currentRound(task) &&
        (entry.view.status === 'failed' || entry.target.current())) return entry.view;
    const bundleError = this.bundleTargetErrors.get(taskId);
    if (bundleError && bundleError.attempt === task.attemptId) return { status: 'failed', error: bundleError.error };
  }

  gitSource(member: RemoteBinding, label: string): GitDeliverySource | null {
    const { remoteTaskId: id, remoteAttemptId: attempt } = member;
    if (!id || !attempt || member.remotePermissionRevoked || !verifiedRemote(this, member)) return null;
    const entry = this.imports.get(id);
    const task = outgoingTask(this.service, id);
    if (!task || !Number.isSafeInteger(task.snapshotRound) || !task.snapshotReceiptId ||
        typeof task.snapshotReceiptId !== 'string' || entry?.snapshot.attemptId !== attempt) return null;
    const { resultBranch: branch, resultOid: oid, receiptKey, phase, round } = this.status(id);
    if (!entry || !branch || !oid || !receiptKey || phase !== 'imported' || task.snapshotRound !== round - 1 ||
        branch !== 'aha/remote-import/' + reviewHandle(entry.target.path, id, oid)) return null;
    const current = () => {
      try {
        this.service.assertRemotePermission(member.id);
        if (member.remotePermissionRevoked || !verifiedRemote(this, member) || entry !== this.imports.get(id)) return false;
        const live = this.status(id);
        return live.phase === 'imported' && live.receiptKey === receiptKey && live.round === round &&
          outgoingTask(this.service, id)?.snapshotRound === round - 1 && live.resultOid === oid && live.resultBranch === branch;
      } catch { return false; }
    };
    if (!current()) return null;
    return {
      agentId: member.id, label, branch, worktreePath: null,
      remote: {
        oid, current,
        receipt: createHash('sha256').update(JSON.stringify([receiptKey, round, oid, entry.target.revision])).digest('hex'),
        validate: async cwd => {
          if (!sameProjectPath(cwd, entry.target.path) || !current()) throw new Error('远端成果与交付仓库或当前轮次不匹配。');
          await this.resolveReview(id, attempt, oid);
          if (!current()) throw new Error('当前轮成果已变化。');
        },
        approve: async target => current() && !!await this.confirmMerge?.(entry.target.path, target, branch, oid),
      },
    };
  }

  async resolveReview(id: string, attempt: string, oid: string, file?: string) {
    const task = outgoingTask(this.service, id);
    const entry = this.imports.get(id);
    const branch = this.importStatus(id)?.branch;
    if (!task || !entry || !branch || task.attemptId !== attempt || entry.snapshot.snapshotOid !== oid ||
        task.deliveryError || !['snapshot-ready', 'stopped'].includes(String(task.status))) {
      throw new Error('当前成果尚未导入或任务已变化，请在远端任务中查看交付状态。');
    }
    const { target, snapshot } = entry;
    await this.verifyReview(target.path, branch, snapshot, target.validate, target.commonDirectory);
    const rootPath = this.reviewPath(basename(branch));
    if (this.importStatus(id)?.branch !== branch) throw new Error('当前轮成果已变化。');
    if (!file) return { rootPath };
    // Absolute paths belong to the sending worker, never to this machine.
    let path = file.replaceAll('\\', '/').replace(/^\.\//, '');
    if (/^(?:[a-z]:)?\//i.test(path)) {
      const key = workerIntentKey(this.service.getStatus().account, task.targetDeviceId, task);
      const marker = '/' + key + '/worktree/';
      const index = path.indexOf(marker);
      if (index < 0) throw new Error('文件不属于本次远端执行目录。');
      path = path.slice(index + marker.length);
    }
    if (path.split('/').some(part => !part || /^\.\.?$|^\.git$|[:\x00-\x1f]/i.test(part))) {
      throw new Error('无效的成果文件路径。');
    }
    const tracked = await runGitCommand(['ls-files', '--stage', '-z', '--', ':(literal)' + path],
      { cwd: rootPath, readOnly: true });
    const absolute = join(rootPath, path);
    if (tracked.exitCode || tracked.truncated || !/^100(?:644|755) /.test(tracked.stdout) ||
        tracked.stdout.split('\t')[1] !== path + '\0' || !sameProjectPath(await realpath(absolute), absolute) ||
        !(await stat(absolute)).isFile()) throw new Error('审查成果中没有此文件或文件路径已变化。');
    await target.validate();
    if (this.imports.get(id) !== entry || this.importStatus(id)?.branch !== branch) throw new Error('成果已更新，请重新打开文件。');
    return { rootPath, relativePath: path };
  }

  async dispatch(input: RemotePlacement): Promise<string> {
    if (!this.enabled()) throw new Error('请先在跨设备设置启用远端执行。');
    const session = this.service.getStatus();
    if (input.origin !== undefined && input.origin !== this.origin()) throw new Error('原协作账号或设备已变化。');
    const assertCurrent = () => {
      this.service.assertRemotePermission?.(input.memberId);
      const next = this.service.getStatus();
      if (!next.connected || session.deviceId !== next.deviceId || session.account?.ownerId !== next.account?.ownerId ||
          session.account?.hubUrl !== next.account?.hubUrl) throw new Error('跨设备协作连接已变化。');
    };
    assertCurrent();
    if (input.cli !== 'codex') throw new Error('无法验证该驱动的外发工具隔离，远端仅支持 Codex。');
    if (!this.service.supportsWorkstreamWorker(input.deviceId)) throw new Error('对端未启用新版远端 Worker。');
    let repo = await discoverProject(input.cwd);
    let approved = false;
    const confirm = async (path: string) => {
      if (!await this.confirmShare?.(path, input.deviceId)) throw new Error('未授权此目录，请在跨设备协作设置中准备共享项目。');
      assertCurrent();
      approved = true;
    };
    if (repo.status === 'directory') {
      await confirm(repo.path);
      repo = await discoverProject((await initializeLocalCollaborationRepository(repo.path)).path);
    }
    if (repo.status !== 'resolved') throw new Error('无法确认本机共享项目。');

    const resolved = await this.service.send('project.resolve', { repositoryIdentity: repo.repositoryIdentity }).catch(error => {
      if (error instanceof HubHttpError && error.code === 'PROJECT_NOT_FOUND') return undefined;
      throw error;
    });
    assertCurrent();
    if (!resolved && !approved) await confirm(repo.path);
    const answer = resolved ?? await this.service.send('project.create', { config: {
      name: basename(repo.path).slice(0, 80), repositoryIdentity: repo.repositoryIdentity,
      ...(repo.repository ? { repository: repo.repository } : {}),
    } });
    if (answer.status !== 'sent') throw new Error('无法确认共享项目。');
    const projectId = answer.value.id;
    for (let attempt = 0; attempt < 40 && !this.service.getSnapshot()?.entities.project.some(row => row.id === projectId); attempt++) {
      assertCurrent();
      await delay(100);
    }
    const grant = this.service.configuration.getProjectGrant(projectId);
    if (grant && !grant.authorized) throw new Error('本机共享项目授权已撤销。');
    if (!grant) {
      if (!approved) await confirm(repo.path);
      assertCurrent();
      if (this.service.configuration.getProjectGrant(projectId)) throw new Error('项目授权已变化，请重新派发。');
      await this.service.configuration.authorizeProject(projectId, repo.path, false, false);
    }
    const registered = await this.service.configuration.resolveProject(projectId);
    const project = this.service.getSnapshot()?.entities.project.find(row => row.id === projectId);
    if (!project) throw new Error('无法确认共享项目。');
    if (!approved && (!sameProjectPath(registered.mount.path, repo.path) ||
        !sameProjectPath(registered.mount.commonDirectory, repo.commonDirectory))) await confirm(repo.path);
    const mount: ProjectMount = await inspectProjectMount(project, repo.path);
    if (!sameProjectPath(mount.path, repo.path) || !sameProjectPath(mount.commonDirectory, repo.commonDirectory)) {
      throw new Error('确认后派发源目录已变化。');
    }
    if (!sameRepositoryIdentity(registered.mount.repositoryIdentity, mount.repositoryIdentity)) {
      throw new Error('本机共享项目与当前工作库身份不同。');
    }

    let binding;
    for (let attempt = 0; attempt < 80; attempt++) {
      assertCurrent();
      binding = this.service.getSnapshot()?.entities.binding.find(row => row.projectId === projectId &&
        row.deviceId === input.deviceId && row.state === 'ready');
      if (binding) break;
      await delay(150);
    }
    const snapshot = this.service.getSnapshot();
    const device = snapshot?.entities.device.find(row => row.id === input.deviceId);
    const slots = device && this.service.getPeerCapacity(device, snapshot?.entities.task ?? []);
    if (!device?.online || device.revoked || !slots?.acceptingTasks || slots.availableSlots < 1 ||
        !Array.isArray(device.agents) || !device.agents.some(agent => agent?.agentId === input.cli && agent.available)) {
      throw new Error('对端离线、无可用槽位或未启用所选智能体。');
    }
    if (!binding || typeof binding.bindingRevision !== 'number') throw new Error('对端尚未授权这个共享项目。');
    const head = await runGitCommand(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: repo.path, readOnly: true });
    const base = head.stdout.trim();
    if (head.exitCode !== 0 || !FULL_GIT_OID.test(base)) throw new Error('无法核对 Git 基线。');
    const current = () => {
      try { assertCurrent(); }
      catch { return false; }
      const live = this.service.configuration.getProjectGrant(projectId);
      if (!this.service.supportsWorkstreamWorker(input.deviceId) || !live?.authorized || live.revision !== registered.revision) return false;
      return this.service.getSnapshot()?.entities.binding.some(row => row.id === binding.id &&
        row.bindingRevision === binding.bindingRevision && row.state === 'ready') === true;
    };
    const transferred = await this.service.transferGitBundle(input.deviceId, repo.path, {
      projectId, bindingRevision: binding.bindingRevision, purpose: 'base', want: base,
    }, repo.repositoryIdentity.provider, current);
    if (!current()) throw new Error('远端项目绑定已变化。');
    if (!transferred) {
      if (!repo.repository) throw new Error('纯本地项目基线未送达。');
      // The execution device fetches this exact marker from its authorized origin.
      const remote = await this.networkGit(['ls-remote', '--refs', 'origin'], { cwd: repo.path, readOnly: true });
      if (remote.exitCode !== 0 || !remote.stdout.split(/\r?\n/).some(line => line.startsWith(base + '\t'))) {
        throw new Error('GitHub 兜底要求批准的基线提交已推送至 origin。');
      }
    }
    if (!current()) throw new Error('远端项目绑定已变化。');
    await this.service.recordDispatchSource(input.memberId, { projectId, mount });
    if (!current()) throw new Error('远端项目绑定已变化。');
    const command = await this.service.send('dispatch.create', {
      task: input.brief, taskTitle: input.name, role: input.name, model: input.model, effort: input.effort,
      taskContext: { constraints: [remotePermissionConstraint(input.permission)] },
      targetDeviceId: input.deviceId, agentId: input.cli, projectId, taskVersion: 1, baseCommit: base,
    }, input.memberId);
    if (command.status !== 'sent') throw new Error('远端派发结果未确认。');
    return command.value.id;
  }

  origin(): string {
    return this.service.dispatchOrigin();
  }

  attempt(memberId: string, device: string, origin: string | undefined, id: string) {
    if (!this.service.getStatus().connected || !origin || origin !== this.origin()) return;
    const task = this.service.getTask(id);
    if (task?.requestId === memberId && task.targetDeviceId === device &&
        task.sourceDeviceId === this.service.getStatus().deviceId && typeof task.attemptId === 'string') return task.attemptId;
  }

  findDispatch(memberId: string, device: string, origin?: string) {
    if (!this.service.getStatus().connected || !origin || origin !== this.origin()) return null;
    const id = this.service.findLocalDispatch(memberId, device);
    return id && !this.attempt(memberId, device, origin, id) ? null : id;
  }

  timeline(taskId: string) {
    const task = outgoingTask(this.service, taskId);
    if (!task || !this.service.configuration.getProjectGrant(String(task.projectId))?.authorized) return null;
    return visibleTimeline(this.service.getPeerWorkerRuntime?.(taskId)) ?? null;
  }

  status(taskId: string) {
    const task = outgoingTask(this.service, taskId);
    const turn = this.timeline(taskId)?.turns.at(-1);
    const result = this.importStatus(taskId);
    const snapshot = (task?.snapshots as RemoteSnapshot[] | undefined)?.at(-1);
    const followups = task?.pendingFollowups as { delivered: boolean }[] | undefined;
    const queued = followups?.some(row => !row.delivered);
    const runtime = task?.status === 'running' ? this.service.getPeerWorkerRuntime?.(taskId) : undefined;
    const error = outgoingError(task, 'dispatchFailure') ?? result?.error ?? outgoingError(task, 'deliveryError');
    const authorized = task && this.service.getStatus().connected !== false &&
      this.service.configuration.getProjectGrant(String(task.projectId))?.authorized;
    const ready = !!result?.branch && result.status === 'imported';
    const status = typeof task?.status === 'string' ? task.status : undefined;
    let phase = result?.status ?? status;
    if (!authorized) phase = 'unavailable';
    else if (status === 'stop-unconfirmed') phase = 'exit-unconfirmed';
    else if (error) phase = 'error';
    else if (task.stopRequested && !task.exitConfirmed) phase = 'stopping';
    else if (runtime?.approvals?.some(row => Date.parse(row.createdAt) > Date.now() - 90_000)) phase = 'approval';
    else if (runtime?.questions?.some(row => Date.parse(row.createdAt) > Date.now() - 90_000)) phase = 'question';
    else if (queued && (status === 'running' || status === 'snapshot-ready')) phase = 'queued';
    const failed = (phase === 'error' && status !== 'released') || status === 'failed' || status === 'rejected' ||
      (task?.status === 'stopped' && (!snapshot || !this.currentRound(task)));
    const assistant = turn?.items.slice().reverse().find(item => item.kind === 'message' && item.role === 'assistant');
    return {
      exitConfirmed: task?.exitConfirmed === true, stopRequested: task?.stopRequested === true,
      received: task?.receivedAt != null, releaseRequested: task?.releaseRequested === true,
      undelivered: (!!task?.deliveryError && status !== 'released') ||
        (status === 'stopped' && !!snapshot && !ready && !task?.releaseRequested),
      status,
      text: assistant?.kind === 'message' ? assistant.text.slice(-2000) : null,
      error, phase, round: 1 + (followups?.length ?? 0),
      review: ready ? '仅只读审查并汇报，禁止自动合入或外发。' :
        failed ? '本轮未确认交付，请报告状态并核对错误。禁止审查旧分支或自行重新派发。' :
          '本轮不可审查。时间线不代表交付，请等待导入回执，勿重复派发。',
      resultOid: ready ? snapshot?.snapshotOid : undefined,
      reviewPath: result?.branch ? this.service.configuration.storage?.knownReview(basename(result.branch)) ??
        join(this.reviewRoot, basename(result.branch)) : undefined,
      resultBranch: result?.branch,
      receiptKey: ready && task && snapshot
        ? JSON.stringify(task.snapshotReceiptId ? [taskId, task.attemptId, 'snapshot-event', task.snapshotReceiptId]
          : [taskId, task.attemptId, snapshot.snapshotOid])
        : authorized && task && !task.releaseRequested && failed
          ? JSON.stringify([taskId, task.attemptId, task.status, snapshot?.snapshotOid, task.snapshotReceiptId, task.deliveryReceiptId])
          : undefined,
    };
  }

  assertCanSupplement(taskId: string) {
    const task = outgoingTask(this.service, taskId);
    if (!task) throw new Error('找不到远端任务。');
    assertOutgoingSupplement(this.service, task);
  }

  operate(taskId: string, operation: 'stop' | 'supplement', requestId?: string, text?: string) {
    return controlOutgoingTask(this.service, taskId, operation, requestId, text);
  }

  async recover(taskId: string, attemptId: string, token: string) {
    const task = outgoingTask(this.service, taskId);
    const grant = task && this.service.configuration.getProjectGrant(String(task.projectId));
    if (this.closed || !this.service.getStatus().connected || !task || task.attemptId !== attemptId ||
        task.releaseRequested || !grant?.authorized) throw new Error('任务或共享授权已变化。');
    const failure = pendingDelivery(task);
    if (failure && token === failure) {
      const target = this.resultTarget(task, current => pendingDelivery(current) === failure);
      await target.validate();
      await this.service.requestResult(taskId, attemptId, failure, grant.revision);
      return;
    }
    const entry = this.imports.get(taskId);
    if (!entry || entry.key !== token || this.importStatus(taskId)?.status !== 'failed' ||
        !['snapshot-ready', 'stopped'].includes(String(task.status))) throw new Error('待导入成果已变化。');
    if (entry.job) return;
    clearTimeout(entry.retry);
    this.imports.delete(taskId);
    this.importResults();
    await this.imports.get(taskId)?.job;
    if (this.importStatus(taskId)?.status !== 'imported') throw new Error('本机导入尚未成功，请检查成果目录和授权。');
  }

  private importResults() {
    if (this.closed || this.service.getStatus().connected === false) return;
    const tasks = this.service.getSnapshot()?.entities.task;
    if (!tasks) return;
    const present = new Set(tasks.map(task => task.id));
    for (const id of this.bundleTargetErrors.keys()) {
      if (!present.has(id)) this.bundleTargetErrors.delete(id);
    }
    for (const [id, entry] of this.imports) {
      if (present.has(id) || entry.job) continue;
      clearTimeout(entry.retry);
      this.imports.delete(id);
    }
    for (const { id } of tasks) {
      const task = outgoingTask(this.service, id);
      if (!task || typeof task.projectId !== 'string' || !Array.isArray(task.snapshots)) continue;
      let entry = this.imports.get(id);
      if (entry?.job) continue;
      const resume = entry?.paused && task.status !== 'released';
      if (!resume && !this.currentRound(task)) continue;
      const result = resume ? entry?.snapshot : task.snapshots.at(-1) as RemoteSnapshot | undefined;
      if (!result) continue;
      const key = resume ? entry!.key : JSON.stringify([task.attemptId, result.snapshotOid]);
      if (!resume && (result.baseCommit !== task.baseCommit || (result.attemptId && result.attemptId !== task.attemptId))) continue;
      if (entry?.key !== key || entry.target.revision !== this.service.configuration.getProjectGrant(task.projectId)?.revision || (!resume && entry.receipt !== task.snapshotReceiptId && entry.view.status === 'failed')) {
        clearTimeout(entry?.retry);
        const target = this.resultTarget(task, now => now.status !== 'released' && !now.releaseRequested &&
          Array.isArray(now.snapshots) && now.snapshots.some(snapshot =>
            snapshot.snapshotOid === result.snapshotOid && snapshot.attemptId === result.attemptId));
        entry = { key, snapshot: result, attempts: 0, view: { status: 'importing' }, target };
        this.imports.set(id, entry);
      }
      const { target } = entry;
      if (entry.retry && !target.current()) {
        clearTimeout(entry.retry);
        entry.retry = undefined;
      }
      if (entry.retry || entry.attempts > importRetryDelays.length) continue;
      const reuse = entry.view.status === 'imported' ? entry.view.branch : undefined;
      if (reuse && entry.receipt === task.snapshotReceiptId) continue;
      entry.receipt = task.snapshotReceiptId;
      if (reuse) entry.attempts = 0;
      const operation = entry;
      operation.attempts++;
      operation.paused = false;
      operation.view = { status: 'importing' };
      const job = reuse
        ? this.verifyReview(target.path, reuse, result, target.validate, target.commonDirectory)
        : this.importResult(target.path, id, String(task.requestId), result, target.validate, target.commonDirectory);
      operation.job = job
        .then(branch => { operation.view = { status: 'imported', branch }; }, error => {
          if (error instanceof ResultImportPaused || (!(error instanceof ResultTargetError) && this.service.getStatus().connected === false)) {
            operation.attempts--;
            operation.paused = true;
            return;
          }
          const message = safePublicationError(error instanceof Error ? error.message : String(error)) || '无法导入远端成果。';
          operation.view = { status: 'failed', error: message };
          console.warn('[remote-review]', message);
          const wait = importRetryDelays[operation.attempts - 1];
          if (error instanceof ResultTargetError) operation.attempts = importRetryDelays.length + 1;
          if (this.closed || wait === undefined || error instanceof ResultTargetError) return;
          operation.retry = setTimeout(() => {
            operation.retry = undefined;
            if (this.service.getStatus().connected === false) operation.paused = true;
            this.importResults();
          }, wait);
          operation.retry.unref();
        })
        .finally(() => {
          operation.job = undefined;
          this.importResults();
          if (this.closed) return;
          try { this.onResultChanged?.(); }
          catch (error) { console.warn('[remote-review] Result listener failed:', error); }
        });
    }
  }

  private async importResult(
    root: string, id: string, requestId: string, result: RemoteSnapshot,
    validate: () => Promise<void>, commonDirectory: string,
  ) {
    await validate();
    if (!FULL_GIT_OID.test(result.snapshotOid) || !FULL_GIT_OID.test(result.baseCommit)) {
      throw new Error('远端成果的提交或共享授权无效。');
    }
    const temporaryRef = bundleResultRef(id);
    if (!await hasBundleCommit(root, result.snapshotOid)) {
      await fetchResult(root, requestId, result, safePublicationError, validate, this.networkGit);
    }
    await validate();
    await verifyResultAncestry(root, result.baseCommit, result.snapshotOid);
    const handle = reviewHandle(root, id, result.snapshotOid);
    const cwd = this.reviewPath(handle, true);
    await this.service.configuration.storage?.flush();
    if (!this.service.configuration.storage) await mkdir(this.reviewRoot, { recursive: true });
    const branch = 'aha/remote-import/' + handle;
    const before = await runGitCommand(['rev-parse', '--verify', 'refs/heads/' + branch], { cwd: root, readOnly: true });
    await validate();
    if (before.exitCode !== 0) {
      const add = await runGitCommand(['worktree', 'add', '-b', branch, '--', cwd, result.snapshotOid], { cwd: root });
      if (add.exitCode !== 0) throw new Error('无法建立本机远端成果工作树。');
    } else if (before.stdout.trim() !== result.snapshotOid) throw new Error('本机成果工作树已变化。');
    else if (await lstat(cwd).then(() => false, error => error.code === 'ENOENT')) {
      const add = await runGitCommand(['worktree', 'add', '--', cwd, branch], { cwd: root });
      if (add.exitCode !== 0) throw new Error('已有成果分支与审查目录不匹配。');
    }
    await this.verifyReview(root, branch, result, validate, commonDirectory);
    await runGitCommand(['update-ref', '-d', temporaryRef, result.snapshotOid], { cwd: root }).catch(() => {});
    return branch;
  }

  // The renderer can name a task only. Derive every path from its verified dispatch and history.
  async cleanReviews(id: string, attempt: string, latestOid: string) {
    const task = outgoingTask(this.service, id);
    const entry = this.imports.get(id);
    const validate = async () => {
      await entry?.target.validate();
      if (!task || !entry || entry.job || this.imports.get(id) !== entry || task.attemptId !== attempt ||
          entry.snapshot.snapshotOid !== latestOid || !this.importStatus(id)?.branch) {
        throw new Error('本轮成果未就绪或任务已变化。');
      }
    };
    await validate();
    if (!entry || !Array.isArray(task?.snapshots)) throw new Error('没有可清理的旧审查目录。');
    const { path: root, commonDirectory } = entry.target;
    let removed = 0;
    let kept = 0;
    for (const snapshot of task.snapshots.slice(0, -1) as RemoteSnapshot[]) {
      if (snapshot.attemptId !== attempt || snapshot.baseCommit !== task.baseCommit ||
          snapshot.snapshotOid === latestOid || !FULL_GIT_OID.test(snapshot.snapshotOid)) continue;
      const handle = reviewHandle(root, id, snapshot.snapshotOid);
      const cwd = this.reviewPath(handle);
      const branch = 'aha/remote-import/' + handle;
      if (await lstat(cwd).then(() => false, error => error.code === 'ENOENT')) continue;
      try {
        if (!sameProjectPath(await realpath(cwd), resolve(cwd))) throw new Error();
        await this.verifyReview(root, branch, snapshot, validate, commonDirectory);
        const check = async (args: string[]) => {
          const result = await runGitCommand(args, { cwd, readOnly: true });
          if (result.exitCode || result.truncated) throw new Error();
          return result.stdout;
        };
        // Include ignored assets, assume-unchanged/skip-worktree flags and private refs.
        if (await check(['ls-files', '--others', '-z']) ||
            (await check(['ls-files', '-v', '--stage', '-z'])).split('\0').some(row => row && !/^H 100(644|755) /.test(row)) ||
            await check(['for-each-ref', 'refs/worktree']) ||
            (await check(['for-each-ref', '--format=%(objectname):%(symref)', 'refs/heads/' + branch])).trim() !== snapshot.snapshotOid + ':') {
          throw new Error();
        }
        await validate();
        if (this.reviewInUse?.(cwd)) throw new Error();
        const result = await runGitCommand(['worktree', 'remove', '--', cwd], { cwd: root });
        if (result.exitCode) throw new Error();
        removed++;
      } catch { kept++; }
    }
    return { removed, kept };
  }

  private async verifyReview(
    root: string, branch: string, result: RemoteSnapshot, validate: () => Promise<void>, commonDirectory: string,
  ) {
    await validate();
    const cwd = this.reviewPath(basename(branch));
    const actual = await resolveLinkedWorktreeGitCommonDir(cwd);
    if (!actual || !sameProjectPath(actual, commonDirectory)) throw new Error('审查工作树与仓库不匹配。');
    const listing = await runGitCommand(['worktree', 'list', '--porcelain', '-z'], { cwd: root, readOnly: true });
    const registered = listing.stdout.split('\0\0').some(record => {
      const [path, head, ref] = record.split('\0');
      return path?.startsWith('worktree ') && sameProjectPath(resolve(path.slice(9)), resolve(cwd)) &&
        head === 'HEAD ' + result.snapshotOid && ref === 'branch refs/heads/' + branch;
    });
    if (listing.exitCode !== 0 || listing.truncated || !registered) throw new Error('审查工作树与成果分支不匹配。');
    const status = await runGitCommand(['status', '--porcelain', '--untracked-files=normal'], { cwd, readOnly: true });
    if (status.exitCode !== 0 || status.truncated || status.stdout) throw new Error('审查工作树不存在或已有本机改动。');
    await validate();
    return branch;
  }

  async close() {
    this.closed = true;
    this.unsubscribe();
    this.stopTarget();
    for (const entry of this.imports.values()) clearTimeout(entry.retry);
    await Promise.allSettled([...this.imports.values()].map(entry => entry.job));
  }
}
import { visibleTimeline } from './peer-worker-runtime.js';
