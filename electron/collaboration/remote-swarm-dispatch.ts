import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { FULL_GIT_OID, runGitCommand, runNetworkGitCommand } from '../git/git-exec.js';
import type { AgentPermissionState } from '../orchestration/agent-permissions.js';
import { HubHttpError } from './connection.js';
import { bundleResultRef, hasBundleCommit } from './git-bundle-sync.js';
import { discoverProject } from './project-identity.js';
import { initializeLocalCollaborationRepository, safePublicationError } from './repository-creation.js';
import { fetchResult, type RemoteSnapshot, verifyResultAncestry } from './remote-result-git.js';
import { remotePermissionConstraint } from './remote-worker-host.js';
import type { CollaborationService } from './service.js';
import { outgoingTask } from './remote-task-view.js';

type ImportView = { status: 'importing' | 'imported' | 'failed'; branch?: string; error?: string };
type ImportEntry = {
  key: string; attempts: number; view: ImportView; job?: Promise<void>; retry?: NodeJS.Timeout;
};
const importRetryDelays = [5_000, 15_000, 30_000];

interface RemotePlacement {
  memberId: string; deviceId: string; cwd: string; cli: string; name: string; brief: string;
  model: string | null; effort: string | null; permission: AgentPermissionState;
}

export class RemoteSwarmDispatch {
  private readonly stopTarget: () => void;
  private readonly unsubscribe: () => void;
  private readonly imports = new Map<string, ImportEntry>();
  private closed = false;

  constructor(private readonly service: CollaborationService, private readonly reviewRoot: string,
    private readonly enabled: () => boolean) {
    this.stopTarget = service.setBundleResultTarget((peer, spec) => {
      const task = outgoingTask(service, spec.taskId ?? '');
      if (!task || task.targetDeviceId !== peer || task.attemptId !== spec.attemptId ||
          task.projectId !== spec.projectId || task.baseCommit !== spec.base) return;
      const grant = service.configuration.getProjectGrant(spec.projectId);
      if (!grant?.authorized) return;
      return { path: grant.mount.path, current: () => {
        const now = outgoingTask(service, task.id);
        const live = service.configuration.getProjectGrant(grant.projectId);
        return live?.authorized === true && live.revision === grant.revision && now !== undefined && now.attemptId === task.attemptId &&
          !now.stopRequested && !now.releaseRequested;
      } };
    });
    this.unsubscribe = service.subscribe(() => this.importResults());
    this.importResults();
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
        .filter(agent => agent?.available === true && typeof agent.agentId === 'string')
        .map(agent => String(agent.agentId)) : [];
      return [{ deviceId: device.id, name: this.service.getDeviceMetricsName(device.id) ?? '远端设备',
        availableSlots: slots.availableSlots, maxSlots: slots.maxSlots, agents, transportPath: this.service.getPeerPath(device.id) }];
    });
    return { devices };
  }

  importStatus(taskId: string): ImportView | undefined {
    return this.imports.get(taskId)?.view;
  }

  async dispatch(input: RemotePlacement): Promise<string> {
    if (!this.enabled()) throw new Error('请先在跨设备设置启用远端执行。');
    const session = this.service.getStatus();
    const assertCurrent = () => {
      const next = this.service.getStatus();
      if (!next.connected || session.deviceId !== next.deviceId || session.account?.ownerId !== next.account?.ownerId ||
          session.account?.hubUrl !== next.account?.hubUrl) throw new Error('跨设备协作连接已变化。');
    };
    assertCurrent();
    if (!this.service.supportsWorkstreamWorker(input.deviceId)) throw new Error('对端未启用新版远端 Worker。');
    let repo = await discoverProject(input.cwd);
    if (repo.status !== 'resolved') repo = await discoverProject((await initializeLocalCollaborationRepository(input.cwd)).path);
    if (repo.status !== 'resolved') throw new Error('无法确认本机共享项目。');
    const evidence = repo;

    const resolved = await this.service.send('project.resolve', { repositoryIdentity: repo.repositoryIdentity }).catch(error => {
      if (error instanceof HubHttpError && error.code === 'PROJECT_NOT_FOUND') return undefined;
      throw error;
    });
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
    if (!grant) await this.service.configuration.authorizeProject(projectId, repo.path, false, true);
    else {
      const registered = await this.service.configuration.resolveProject(projectId);
      if (registered.mount.repositoryIdentity.initialCommit !== evidence.repositoryIdentity.initialCommit) {
        throw new Error('本机共享项目与当前工作库身份不同。');
      }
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
      const remote = await runNetworkGitCommand(['ls-remote', '--refs', 'origin'], { cwd: repo.path, readOnly: true });
      if (remote.exitCode !== 0 || !remote.stdout.split(/\r?\n/).some(line => line.startsWith(base + '\t'))) {
        throw new Error('GitHub 兜底要求批准的基线提交已推送至 origin。');
      }
    }
    const command = await this.service.send('dispatch.create', {
      task: input.brief, taskTitle: input.name, role: input.name, model: input.model, effort: input.effort,
      taskContext: { constraints: [remotePermissionConstraint(input.permission)] },
      targetDeviceId: input.deviceId, agentId: input.cli, projectId, taskVersion: 1, baseCommit: base,
    }, input.memberId);
    if (command.status !== 'sent') throw new Error('远端派发结果未确认。');
    return command.value.id;
  }

  timeline(taskId: string) {
    return this.service.getPeerWorkerRuntime(taskId)?.timeline ?? null;
  }

  status(taskId: string) {
    const task = outgoingTask(this.service, taskId);
    const turn = this.timeline(taskId)?.turns.at(-1);
    const assistant = turn?.items.slice().reverse().find(item => item.kind === 'message' && item.role === 'assistant');
    return {
      status: typeof task?.status === 'string' ? task.status : undefined,
      text: assistant?.kind === 'message' ? assistant.text.slice(-2000) : null,
    };
  }

  async operate(taskId: string, operation: 'stop' | 'supplement', requestId?: string, text?: string) {
    const task = outgoingTask(this.service, taskId);
    if (!task) throw new Error('找不到远端任务。');
    await this.service.send('task.control', { taskId, attemptId: task.attemptId, operation,
      ...(operation === 'supplement' ? { text, controlEpoch: Number(task.controlEpoch ?? 0) } : {}) }, requestId);
  }

  private importResults() {
    if (this.closed) return;
    const tasks = this.service.getSnapshot()?.entities.task;
    if (!tasks) return;
    const present = new Set(tasks.map(task => task.id));
    for (const [id, entry] of this.imports) {
      if (present.has(id) || entry.job) continue;
      clearTimeout(entry.retry);
      this.imports.delete(id);
    }
    for (const { id } of tasks) {
      const task = outgoingTask(this.service, id);
      if (!task || task.status !== 'snapshot-ready' || typeof task.projectId !== 'string' || !Array.isArray(task.snapshots)) continue;
      const result = task.snapshots.at(-1) as RemoteSnapshot | undefined;
      const key = JSON.stringify([task.attemptId, result?.snapshotOid]);
      if (!result || result.baseCommit !== task.baseCommit) continue;
      let entry = this.imports.get(id);
      if (entry?.job) continue;
      const grant = this.service.configuration.getProjectGrant(task.projectId);
      if (!grant?.authorized) continue;
      if (entry?.key !== key) {
        clearTimeout(entry?.retry);
        entry = { key, attempts: 0, view: { status: 'importing' } };
        this.imports.set(id, entry);
      }
      if (entry.retry || entry.view.status === 'imported' || entry.attempts > importRetryDelays.length) continue;
      const operation = entry;
      operation.attempts++;
      operation.view = { status: 'importing' };
      const current = () => {
        const live = this.service.configuration.getProjectGrant(grant.projectId);
        const activeTask = outgoingTask(this.service, id);
        return live?.authorized === true && live.revision === grant.revision && activeTask?.attemptId === task.attemptId;
      };
      operation.job = this.importResult(grant.mount.path, id, String(task.requestId), result, current)
        .then(branch => { operation.view = { status: 'imported', branch }; }, error => {
          const message = safePublicationError(error instanceof Error ? error.message : String(error)) || '无法导入远端成果。';
          operation.view = { status: 'failed', error: message };
          console.warn('[remote-review]', message);
          const wait = importRetryDelays[operation.attempts - 1];
          if (this.closed || wait === undefined) return;
          operation.retry = setTimeout(() => {
            operation.retry = undefined;
            this.importResults();
          }, wait);
          operation.retry.unref();
        })
        .finally(() => {
          operation.job = undefined;
          this.importResults();
        });
    }
  }

  private async importResult(root: string, id: string, requestId: string, result: RemoteSnapshot, current: () => boolean) {
    if (!FULL_GIT_OID.test(result.snapshotOid) || !FULL_GIT_OID.test(result.baseCommit) || !current()) {
      throw new Error('远端成果的提交或共享授权无效。');
    }
    const temporaryRef = bundleResultRef(id);
    if (!await hasBundleCommit(root, result.snapshotOid)) await fetchResult(root, requestId, result, safePublicationError);
    await verifyResultAncestry(root, result.baseCommit, result.snapshotOid);
    const handle = createHash('sha256').update(JSON.stringify([root, id, result.snapshotOid])).digest('hex').slice(0, 20);
    const cwd = join(this.reviewRoot, handle);
    await mkdir(this.reviewRoot, { recursive: true });
    const branch = 'aha/remote-import/' + handle;
    const before = await runGitCommand(['rev-parse', '--verify', 'refs/heads/' + branch], { cwd: root, readOnly: true });
    if (!current()) throw new Error('远端成果的共享授权已变化。');
    if (before.exitCode !== 0) {
      const add = await runGitCommand(['worktree', 'add', '-b', branch, '--', cwd, result.snapshotOid], { cwd: root });
      if (add.exitCode !== 0) throw new Error('无法建立本机远端成果工作树。');
    } else if (before.stdout.trim() !== result.snapshotOid) throw new Error('本机成果工作树已变化。');
    await runGitCommand(['update-ref', '-d', temporaryRef, result.snapshotOid], { cwd: root }).catch(() => {});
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
