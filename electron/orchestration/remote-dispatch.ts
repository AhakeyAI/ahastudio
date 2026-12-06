import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { HubHttpError } from '../collaboration/connection.js';
import { inspectProjectMount, sameRepositoryIdentity } from '../collaboration/local-project-access.js';
import { discoverProject, type StableRepositoryIdentity } from '../collaboration/project-identity.js';
import { assertHubCommand, type HubEntity } from '../collaboration/protocol.js';
import type { CollaborationService, CollaborationStatus } from '../collaboration/service.js';
import type { PreparationFailure } from '../collaboration/state.js';
import { runGitHubCli, type GitHubCli } from '../collaboration/github-cli.js';
import {
  createPrivateRepository, readRepositoryPublication, repositorySetup, saveRepositoryPublication, type PrivateRepositorySetup,
} from '../collaboration/repository-creation.js';
import { errorMessage, remoteErrorMessage } from '../format-error.js';
import { runGitCommand } from '../git/git-exec.js';
import type { CreateHeldProposalInput, DispatchProposalManager } from './dispatch-proposals.js';
import { remoteAgentHandle, type RemoteAgentSelection, type RemoteTarget } from './dispatch-location-types.js';
import { REMOTE_DISPATCH_ISSUE_LABELS, type RemoteDispatchIssueKind } from './remote-dispatch-issues.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import type { OrchestrationStore } from './orchestration-store.js';
import { fetchResult, RemoteResultFetchError, type RemoteSnapshot } from './remote-result-git.js';
import { inspectWorkerDiff } from './worker-git-integration.js';
import { prepareWorkerWorktreePlacement, removeOwnedWorkerWorktree } from './worker-worktree-placement.js';
import {
  OrchestrationError, type OrchestrationDispatchProposal, type OrchestrationDispatchRecord,
  type OrchestrationTaskRecord, type OrchestrationMessageType, type OrchestrationTaskContext,
  type WorkerApprovalPayload,
} from './orchestration-types.js';

export interface RemoteAgentCandidate extends RemoteAgentSelection {
  handle: string;
  deviceName: string;
  projectId?: string;
  online: boolean;
  authorized: boolean;
  acceptingTasks: boolean;
  availableSlots: number;
  full: boolean;
  reason?: string;
}

export interface RemoteDispatchApproval {
  proposal: OrchestrationDispatchProposal;
  taskId: string;
  requestId: string;
  target: RemoteTarget;
  account: string;
  payload: Record<string, unknown>;
  repositoryPath?: string;
}

type ProposalRequest = ({
  task: OrchestrationTaskRecord;
} | {
  runId: string;
  spec: string;
  taskContext?: OrchestrationTaskContext | null;
  createTask(): OrchestrationTaskRecord;
}) & {
  selection: RemoteAgentSelection;
  from: string;
  cwd?: string;
  role?: string;
  model?: string;
  effort?: string;
  selectionReason?: string;
  requireUi?: boolean;
  confirmedProposalId?: string;
  proposalId?: string;
  projectId?: string;
  taskVersion?: number;
};

export interface RemoteWorkerMessage {
  id: string;
  kind: 'question' | 'report';
  text: string;
  options?: string[];
  outcome?: string;
  attemptId?: string;
}

export type PendingRemoteProposal = {
  status: 'awaiting_confirmation';
  proposalId: string;
  taskId: string;
};

type ProposalResult =
  | { dispatch: OrchestrationDispatchRecord }
  | PendingRemoteProposal;

export interface RemoteDispatchOptions {
  collaboration: CollaborationService;
  confirmProjectCreation(canonicalUrl: string): Promise<boolean>;
  github?: GitHubCli;
  confirmRepositoryCreation?(url: string): Promise<boolean>;
  confirmRepositoryPush?(url: string, branch: string, commit: string): Promise<boolean>;
  confirmUpstreamBase?(baseCommit: string): Promise<boolean>;
  getRepositoryPath?(): string | undefined;
}

const PULL_RETRY_DELAYS_MS = [10_000, 30_000, 120_000, 300_000] as const;
const PREPARATION_REASONS: Record<PreparationFailure, string> = {
  CREDENTIAL_MISSING: 'B 的 GitHub 凭据缺失或失效',
  REPOSITORY_NOT_OWNED: '仓库不属于 B 已登录的 GitHub 账号',
  REPOSITORY_NOT_PRIVATE: '仓库不是私有仓库',
  TARGET_EXISTS: 'B 的目标目录已存在',
  PREPARE_FAILED: 'B 准备仓库失败',
};

function bindingUnavailable(binding?: HubEntity): string {
  if (binding?.state === 'preparing') return 'B 正在准备仓库';
  const reason = binding?.reasonCode;
  return binding?.state === 'invalid' && typeof reason === 'string' && Object.hasOwn(PREPARATION_REASONS, reason)
    ? PREPARATION_REASONS[reason as PreparationFailure] : 'B 未授权该项目';
}

function rejected(message: string): OrchestrationError {
  return new OrchestrationError('operation_rejected', message);
}

function accountScope(status: CollaborationStatus): string | undefined {
  return status.account && status.deviceId
    ? JSON.stringify([status.account.hubUrl, status.account.ownerId, status.deviceId])
    : undefined;
}

function sameTarget(a: RemoteTarget, b: RemoteTarget): boolean {
  return a.deviceId === b.deviceId && a.agentId === b.agentId && a.projectId === b.projectId;
}

function relativePath(path: string, root: string, cwd: string): string {
  const absolute = resolve(cwd, path);
  const value = relative(root, absolute).replace(/\\/g, '/');
  if (value === '..' || value.startsWith('../') || isAbsolute(value) ||
      (process.platform !== 'win32' && win32.isAbsolute(path) && !isAbsolute(path))) {
    throw rejected('远端 brief 中的文件必须位于共享仓库内。');
  }
  return value || '.';
}

function relativeText(text: string, root: string, cwd: string): string {
  let result = text;
  for (const path of [cwd, root].sort((a, b) => b.length - a.length)) {
    for (const spelling of new Set([path, path.replace(/\\/g, '/')])) {
      const escaped = spelling.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
      const matcher = new RegExp(escaped + '([\\\\/][^\\s"\\x27\\x60),;]*|(?=$|[\\s"\\x27\\x60),:;]))',
        process.platform === 'win32' ? 'gi' : 'g');
      const location = relativePath(path, root, root);
      result = result.replace(matcher, (_match, suffix: string) => {
        if (!suffix) return location;
        const slashes = suffix.replace(/\\/g, '/');
        return location === '.' ? slashes.slice(1) : location + slashes;
      });
    }
  }
  if (/(?:^|[\s"'(=\x60])(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))\S/.test(result)) {
    throw rejected('远端 brief 中含有共享仓库之外的绝对路径。');
  }
  return result;
}

async function remoteBase(root: string, confirm?: RemoteDispatchOptions['confirmUpstreamBase']): Promise<string> {
  const git = (args: string[]) => runGitCommand(args, { cwd: root, readOnly: true });
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim();
  const remote = await git(['ls-remote', '--refs', 'origin', 'refs/heads/*', 'refs/tags/*']);
  if (remote.exitCode !== 0 || remote.truncated) throw rejected('无法核对共享仓库 origin 的已推送提交。');
  const known = [...new Set(remote.stdout.split(/\r?\n/).map(line => line.split(/\s+/)[0])
    .filter(oid => /^[a-f0-9]{40}$/.test(oid)))];
  const isPublished = async (oid: string) => {
    if (!/^[a-f0-9]{40}$/.test(oid)) return false;
    if (known.includes(oid)) return true;
    for (const tip of known) {
      if ((await git(['merge-base', '--is-ancestor', oid, tip])).exitCode === 0) return true;
    }
    return false;
  };
  if (await isPublished(head)) return head;
  const upstream = (await git(['rev-parse', '--verify', '@{upstream}^{commit}'])).stdout.trim();
  if (confirm && await isPublished(upstream) && await confirm(upstream)) return upstream;
  throw rejected('当前提交尚未推送到共享仓库。请先推送，或选择已推送的上游提交后重新确认。');
}

export class RemoteDispatchService {
  private creatingRepository = false;
  private readonly requests = new Map<string, Promise<ProposalResult>>();
  private readonly pending = new Map<string, PendingRemoteProposal>();
  private readonly sends = new Map<string, Promise<OrchestrationDispatchRecord>>();
  private readonly pulls = new Set<string>();
  private readonly releases = new Set<string>();
  private pullRetryTimer?: ReturnType<typeof setTimeout>;
  private nextPullRetryAt = Infinity;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: OrchestrationStore,
    private readonly proposals: DispatchProposalManager,
    private readonly options: RemoteDispatchOptions,
    private readonly emit: (reason: string, runId?: string) => void,
    private readonly notify: (mailbox: string, type: OrchestrationMessageType) => void,
  ) {
    this.unsubscribe = options.collaboration.subscribe(() => this.synchronize());
    this.synchronize();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.pullRetryTimer);
    this.unsubscribe();
  }

  async retryResultPull(proxy: OrchestrationDispatchRecord): Promise<void> {
    const { collaboration } = this.options;
    const row = collaboration.getSnapshot()?.entities.task.find(task => task.id === proxy.hubTaskId);
    const latest = (row?.snapshots as RemoteSnapshot[] | undefined)?.at(-1);
    const failure = proxy.remotePullFailure;
    if (!collaboration.getStatus().connected || proxy.remoteState !== 'awaiting_pull' || !row || !latest ||
        !failure?.retryable || failure.attemptId !== row.attemptId || failure.snapshotOid !== latest.snapshotOid ||
        !this.currentResult(proxy, row, latest)) throw rejected('当前成果无法重试拉取，请刷新任务状态。');
    if (this.pulls.has(proxy.id)) throw rejected('正在拉取远端成果，请稍候。');
    const error = await this.performResultPull(proxy, row, latest, failure.failures);
    if (error) throw rejected(error);
  }

  async release(proxy: OrchestrationDispatchRecord): Promise<{
    dispatch: OrchestrationDispatchRecord; closedPane: boolean; removedWorktree: boolean; removedBranch: boolean;
  }> {
    const { collaboration } = this.options;
    if (accountScope(collaboration.getStatus()) !== proxy.remoteAccount || !proxy.hubTaskId || !proxy.attemptId) {
      throw rejected('远端任务身份无法核对。');
    }
    if (proxy.remoteState === 'released' || proxy.remoteState === 'release_pending') {
      return { dispatch: proxy, closedPane: false, removedWorktree: false, removedBranch: false };
    }
    if (this.pulls.has(proxy.id) || this.releases.has(proxy.id)) throw rejected('正在处理远端成果，请稍后重试释放。');
    this.releases.add(proxy.id);
    try {
      const mirrors = proxy.remoteMirrors ?? [];
      for (const mirror of mirrors) {
        const removed = await removeOwnedWorkerWorktree({
          worktreePath: mirror.path, repoRootPath: proxy.repoRootPath,
          deleteBranch: mirror.branch, expectedBranchOid: mirror.oid, allowSquashCasDelete: true,
        });
        const branchAbsent = proxy.repoRootPath && !removed.removedBranch &&
          (await runGitCommand(['show-ref', '--verify', '--quiet', 'refs/heads/' + mirror.branch],
            { cwd: proxy.repoRootPath, readOnly: true })).exitCode === 1;
        if (existsSync(mirror.path) || !removed.removedBranch && !branchAbsent) {
          throw rejected('镜像 worktree 或本机分支未能安全删除。');
        }
        this.store.updateRemoteDispatch(proxy.id, {
          remoteMirrors: (this.store.getDispatchContext(proxy.id)?.remoteMirrors ?? []).filter(item => item.path !== mirror.path),
        });
        this.store.flushRemoteDispatch();
      }
      const operation = proxy.remoteState === 'offered' ? 'stop' : 'release';
      const requestId = 'release:' + createHash('sha256').update(proxy.remoteAccount + ':' + proxy.attemptId + ':' + operation).digest('hex');
      await collaboration.send('task.control', { taskId: proxy.hubTaskId, attemptId: proxy.attemptId, operation }, requestId);
      const latest = this.store.getDispatchContext(proxy.id)!;
      this.store.updateRemoteDispatch(proxy.id, { ownsWorktree: false, ownsBranch: false,
        ...(!['released', 'stopped'].includes(latest.remoteState ?? '') ?
          { remoteState: operation === 'release' ? 'release_pending' : 'stop_pending' } : {}),
      });
      this.store.flushRemoteDispatch();
      this.emit('dispatch:remote-release', proxy.runId);
      return { dispatch: this.store.getDispatchContext(proxy.id)!, closedPane: false,
        removedWorktree: mirrors.length > 0, removedBranch: mirrors.length > 0 };
    } finally {
      this.releases.delete(proxy.id);
    }
  }

  async stop(proxy: OrchestrationDispatchRecord): Promise<OrchestrationDispatchRecord> {
    const { collaboration } = this.options;
    if (accountScope(collaboration.getStatus()) !== proxy.remoteAccount || !proxy.hubTaskId || !proxy.attemptId) {
      throw rejected('远端任务身份无法核对。');
    }
    if (['stopped', 'released', 'stop_pending', 'release_pending'].includes(proxy.remoteState ?? '')) return proxy;
    const requestId = 'stop:' + createHash('sha256').update(proxy.remoteAccount + ':' + proxy.attemptId).digest('hex');
    const result = await collaboration.send('task.control', {
      taskId: proxy.hubTaskId, attemptId: proxy.attemptId, operation: 'stop',
    }, requestId);
    if (result.status === 'sent') this.apply(proxy, result.value, collaboration.getStatus().connected && !proxy.remoteSyncStale);
    else if (this.store.updateRemoteDispatch(proxy.id, { remoteState: 'stop_pending' })) {
      this.store.flushRemoteDispatch();
      this.emit('dispatch:remote-stop', proxy.runId);
    }
    return this.store.getDispatchContext(proxy.id)!;
  }

  listApprovals(runId?: string): WorkerApprovalPayload[] {
    const { collaboration } = this.options;
    const status = collaboration.getStatus();
    const account = accountScope(status);
    const snapshot = collaboration.getSnapshot();
    if (!status.connected || !snapshot) return [];
    return snapshot.entities.approval.flatMap(approval => {
      if (approval.sourceDeviceId !== status.deviceId || approval.invalidated || approval.decision ||
          approval.effectiveDecision || Number(approval.deadlineAt) <= Date.now()) return [];
      const proxy = this.store.listDispatches().find(dispatch => dispatch.hubTaskId === approval.taskId &&
        dispatch.remoteAccount === account && dispatch.attemptId === approval.attemptId &&
        dispatch.remoteDispatchId === approval.dispatchId && dispatch.remoteState === 'running' &&
        (!runId || dispatch.runId === runId));
      if (!proxy) return [];
      return [{
        approvalId: approval.id, dispatchId: proxy.id, taskId: proxy.taskId, runId: proxy.runId,
        workerHandle: proxy.assigneeHandle, ptyId: '', provider: proxy.cliId ?? '',
        eventName: 'PermissionRequest', toolName: String(approval.tool), message: String(approval.description),
        status: 'pending', createdAt: new Date(Number(approval.deadlineAt) - 100_000).toISOString(),
      }];
    });
  }

  async decideApproval(approval: WorkerApprovalPayload, decision: 'allow' | 'deny'): Promise<{ approval: WorkerApprovalPayload }> {
    await this.options.collaboration.send('approval.decide', { approvalId: approval.approvalId, decision });
    return { approval };
  }

  async supplement(proxy: OrchestrationDispatchRecord, text: string, replyTo?: string): Promise<void> {
    const collaboration = this.options.collaboration;
    if (accountScope(collaboration.getStatus()) !== proxy.remoteAccount || !proxy.hubTaskId || !proxy.attemptId ||
        !proxy.remoteDispatchId || !text.trim()) throw rejected('远端执行尚未就绪，无法送达补充。');
    if (proxy.remoteState === 'stopped' || proxy.remoteState === 'stop_pending') {
      throw rejected('原执行已结束或正在停止。');
    }
    if (proxy.remoteTakenOver) throw rejected('B 已接管，暂缓远端输入。');
    const requestId = replyTo ? 'a:' + createHash('sha256')
      .update(proxy.attemptId + ':' + (proxy.remoteControlEpoch ?? 0) + ':' + replyTo).digest('hex') : randomUUID();
    await collaboration.send('task.control', {
      taskId: proxy.hubTaskId, attemptId: proxy.attemptId, operation: 'supplement',
      controlEpoch: proxy.remoteControlEpoch ?? 0, text, ...(replyTo ? { replyTo } : {}),
    }, requestId);
  }

  async repositoryCreationStatus(cwd?: string): Promise<PrivateRepositorySetup | undefined> {
    if (!cwd) return;
    const publication = await readRepositoryPublication(cwd);
    const canCreate = this.options.collaboration.getStatus().connected &&
      this.options.confirmRepositoryCreation && this.options.confirmRepositoryPush;
    const setup = canCreate ? await repositorySetup(cwd) : undefined;
    if (setup || publication) {
      return {
        suggestedName: setup?.suggestedName,
        ...(setup?.needsInit ? { needsGitInit: true } : {}),
        ...(setup?.needsInitialCommit ? { needsInitialCommit: true } : {}),
        publication,
      };
    }
  }

  async createRepository(cwd: string, name: string) {
    const { collaboration, github, confirmRepositoryCreation, confirmRepositoryPush } = this.options;
    const account = accountScope(collaboration.getStatus());
    if (!account || !confirmRepositoryCreation || !confirmRepositoryPush) throw rejected('请先连接协作 Hub。');
    const assertCurrent = () => {
      const status = collaboration.getStatus();
      if (this.disposed || !status.connected || accountScope(status) !== account) throw rejected('协作连接已变化。');
    };
    assertCurrent();
    if (this.creatingRepository) throw rejected('已有仓库正在创建，请等待该操作结束。');
    this.creatingRepository = true;
    try {
      const result = await createPrivateRepository({
        cwd, name, github: github ?? runGitHubCli, confirmCreate: confirmRepositoryCreation,
        confirmPush: confirmRepositoryPush, assertCurrent,
      });
      if (result.status !== 'pushed') return result;
      let project: HubEntity;
      try {
        assertCurrent();
        const evidence = await discoverProject(cwd);
        if (evidence.status !== 'resolved' || !evidence.repository || evidence.repository.canonicalUrl !== result.url) {
          throw rejected('请核对本机 Git 仓库的 origin。');
        }
        project = await this.resolveProject(evidence.repository, evidence.repositoryIdentity, evidence.path, account);
      } catch (error) {
        await saveRepositoryPublication(cwd, { stage: 'pushed', url: result.url, error: errorMessage(error) });
        throw error;
      }
      await saveRepositoryPublication(cwd);
      return { ...result, projectId: project.id };
    } finally {
      this.creatingRepository = false;
    }
  }

  async listAgents(cwd?: string): Promise<RemoteAgentCandidate[]> {
    const evidence = cwd && await discoverProject(cwd).catch(() => undefined);
    const snapshot = this.options.collaboration.getSnapshot();
    const project = evidence && evidence.status === 'resolved' && evidence.repository
      ? snapshot?.entities.project.find(row => row.repositoryIdentity &&
        sameRepositoryIdentity(evidence.repositoryIdentity, row.repositoryIdentity as StableRepositoryIdentity))
      : undefined;
    return this.candidates(project?.id);
  }

  private candidates(projectId?: string): RemoteAgentCandidate[] {
    const { collaboration } = this.options;
    const status = collaboration.getStatus();
    const snapshot = collaboration.getSnapshot();
    if (!snapshot) return [];
    return snapshot.entities.device.filter(d => d.id !== status.deviceId).flatMap(device => {
      const binding = snapshot.entities.binding.find(b => b.projectId === projectId && b.deviceId === device.id);
      const authorized = binding?.state === 'ready';
      const online = status.connected && device.online === true && !device.revoked;
      const full = Number(device.activeTasks) >= Number(device.maxConcurrency);
      const availableSlots = Math.max(0, Number(device.maxConcurrency) - Number(device.activeTasks));
      const acceptingTasks = device.acceptingTasks === true;
      const agents = device.agents as { agentId: string; available: boolean; executionModes: string[] }[];
      return agents.filter(a => a.executionModes.includes('worker')).map(agent => ({
        deviceId: device.id, agentId: agent.agentId, deviceName: String(device.name ?? device.id),
        handle: remoteAgentHandle(device.id, agent.agentId), projectId, online, authorized, acceptingTasks, availableSlots, full,
        reason: !online ? '设备离线' : !device.acceptingTasks ? '设备已关闭接单' :
          !agent.available ? 'Agent 不可用' : !projectId ? '共享项目尚未建立' :
          !authorized ? bindingUnavailable(binding) : binding?.allowRemotePush !== true ? 'B 未授权成果推送' :
          full ? '设备已满额' : undefined,
      }));
    });
  }

  propose(input: ProposalRequest): Promise<ProposalResult> {
    const task = 'task' in input ? input.task : input;
    const { deviceId, agentId } = input.selection;
    const key = JSON.stringify(input.proposalId
      ? [input.proposalId, 'id' in task ? task.id : null, deviceId, agentId, input.projectId,
        input.taskVersion, input.model, input.effort]
      : [accountScope(this.options.collaboration.getStatus()), task.runId, 'id' in task ? task.id : null,
        input.from, task.spec, task.taskContext ?? null, deviceId, agentId, input.projectId, input.taskVersion,
        input.role, input.model, input.effort, input.requireUi, input.confirmedProposalId]);
    const pending = this.pending.get(key);
    if (pending && this.proposals.getProposal(pending.proposalId)?.status === 'pending') return Promise.resolve(pending);
    const inFlight = this.requests.get(key);
    if (inFlight) return inFlight;
    const job = this.prepare(input, key).finally(() => this.requests.delete(key));
    this.requests.set(key, job);
    return job;
  }

  private async prepare(input: ProposalRequest, key: string): Promise<ProposalResult> {
    const { selection, from } = input;
    const { collaboration } = this.options;
    const account = accountScope(collaboration.getStatus());
    const plan = 'task' in input ? input.task : input;
    const reportPreflight = (error: unknown, taskId?: string): never => {
      if (this.store.getRun(plan.runId)) {
        this.postIssue(plan.runId, selection.deviceId, selection.agentId, 'dispatch', error,
          { taskId: taskId ?? ('task' in input ? input.task.id : undefined), taskTitle: plan.spec.split('\n', 1)[0]?.trim().slice(0, 120) });
      }
      throw error;
    };
    if (!account || !collaboration.getStatus().connected) return reportPreflight(rejected('请先连接协作 Hub。'));
    if (input.proposalId) {
      if (!('task' in input)) throw rejected('远端派发需要当前任务的用户批准。');
      const { task } = input;
      const approved = this.store.getRemoteDispatchApproval(input.proposalId);
      if (!approved || approved.taskId !== task.id ||
          !sameTarget(approved.target, { kind: 'remote', ...selection, projectId: input.projectId ?? approved.target.projectId }) ||
          (input.taskVersion !== undefined && input.taskVersion !== approved.proposal.taskVersion) ||
          (input.model !== undefined && input.model !== approved.proposal.model) ||
          (input.effort !== undefined && input.effort !== approved.proposal.effort)) {
        throw rejected('远端目标或任务版本已变更，请重新确认派发。');
      }
      return { dispatch: await this.dispatchRemote(task.id, approved.target, input.proposalId) };
    }
    if ('task' in input && (input.task.status !== 'ready' || input.task.remoteProposal)) {
      throw rejected('任务当前无法派发。已有远端提案的任务需新建后改派。');
    }
    const { root, cwd, target, deviceName, baseCommit, taskVersion } =
      await this.prepareTarget(input, account).catch(error => reportPreflight(error));
    const task = 'task' in input ? this.store.requireTask(input.task.id) : input.createTask();
    if (task.status !== 'ready' || task.remoteProposal || (task.taskVersion ?? 1) !== taskVersion) {
      return reportPreflight(rejected('任务已变更或已有远端提案，请新建任务后改派。'), task.id);
    }
    const { title, payload, proposalInput } = (() => {
      try {
        const pathText = (value: string) => relativeText(value, root, cwd);
        const taskText = pathText(task.spec);
        const title = Array.from(pathText(task.taskTitle)).slice(0, 80).join('');
        const role = Array.from(pathText(input.role || task.displayName || 'worker')).slice(0, 80).join('');
        const context = task.taskContext;
        const files = context?.files?.map(file => relativePath(file, root, cwd));
        const payload = {
          task: taskText, taskTitle: title, role, model: input.model ?? null, effort: input.effort ?? null,
          ...(context ? { taskContext: {
            ...(context.background ? { context: pathText(context.background) } : {}),
            ...(context.constraints ? { constraints: context.constraints.map(pathText) } : {}),
            ...(context.acceptance ? { acceptance: pathText(context.acceptance) } : {}),
            ...(files ? { files } : {}),
          } } : {}),
          targetDeviceId: target.deviceId, projectId: target.projectId, agentId: target.agentId, taskVersion, baseCommit,
        };
        assertHubCommand({ protocol: 2, action: 'dispatch.create', requestId: 'approval-check', payload });
        const proposalInput: CreateHeldProposalInput = {
          coordinatorPaneId: from, runId: task.runId, role, task: taskText,
          taskContext: context && {
            background: payload.taskContext?.context, constraints: payload.taskContext?.constraints,
            files, acceptance: payload.taskContext?.acceptance,
          },
          planSummary: title, requestedAgent: target.agentId, resolvedAgent: target.agentId,
          executionLabel: deviceName + ' · ' + target.agentId,
          selectionReason: input.selectionReason ?? '指定远端 Agent',
          taskKind: 'implementation', worktree: true, model: payload.model, effort: payload.effort, terminal: null,
          targetDeviceId: target.deviceId, projectId: target.projectId, agentId: target.agentId, taskVersion,
        };
        return { title, payload, proposalInput };
      } catch (error) {
        return reportPreflight(error, task.id);
      }
    })();
    const saveApproval = (proposal: OrchestrationDispatchProposal) => {
      const current = this.store.requireTask(task.id);
      const pending = current.remoteProposal;
      const validProposal = input.requireUi === false ? !pending :
        pending?.status === 'pending' && pending.proposalId === proposal.id;
      if ((current.taskVersion ?? 1) !== taskVersion || current.status !== 'ready' || !validProposal ||
          this.disposed || accountScope(collaboration.getStatus()) !== account) {
        throw rejected('任务或账号已变更，请重新确认派发。');
      }
      const approved = { ...payload, model: proposal.model, effort: proposal.effort };
      const requestId = randomUUID();
      assertHubCommand({ protocol: 2, action: 'dispatch.create', requestId, payload: approved });
      this.store.saveRemoteDispatchApproval({ proposal, taskId: task.id, target, account, requestId, payload: approved,
        repositoryPath: root });
    };
    const dispatchApproved = async (proposalId: string) => {
      try {
        return await this.dispatchRemote(task.id, target, proposalId);
      } catch (error) {
        const reason = this.issueMessage(error, 'dispatch');
        if (this.store.getTask(task.id)?.remoteProposal?.status === 'approved') {
          this.store.setRemoteTaskProposal(task.id, { proposalId, status: 'failed', reason });
        }
        if (!this.store.getLatestDispatchForTask(task.id)?.failureSummary) {
          this.postIssue(task.runId, target.deviceId, target.agentId, 'dispatch', reason, { taskId: task.id });
        }
        throw error;
      }
    };
    if (input.requireUi === false) {
      const now = new Date().toISOString();
      const proposal: OrchestrationDispatchProposal = {
        ...proposalInput, id: input.confirmedProposalId ?? 'prop_' + randomUUID(),
        createdAt: now, resolvedAt: now, reason: null, status: 'approved',
      };
      try { saveApproval(proposal); } catch (error) { return reportPreflight(error, task.id); }
      return { dispatch: await dispatchApproved(proposal.id) };
    }
    const held = this.proposals.openHeldProposal(proposalInput, undefined, saveApproval);
    const pending: PendingRemoteProposal = {
      status: 'awaiting_confirmation', proposalId: held.proposal.id, taskId: task.id,
    };
    try {
      this.store.setRemoteTaskProposal(task.id, { proposalId: held.proposal.id, status: 'pending', reason: null });
    } catch (error) {
      this.proposals.rejectProposal(held.proposal.id, '无法保存远端提案。');
      return reportPreflight(error, task.id);
    }
    this.pending.set(key, pending);
    void held.resolution.then(async result => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
      const current = this.store.getTask(task.id)?.remoteProposal;
      if (this.disposed || !current || current.proposalId !== held.proposal.id || current.status === 'cancelled') return;
      if (result.decision !== 'approved') {
        this.store.setRemoteTaskProposal(task.id, {
          proposalId: held.proposal.id, status: result.decision, reason: result.reason ?? '远端派发未获确认。',
        });
        this.postProposalResult(task, title, deviceName, target.agentId,
          result.decision === 'expired' ? '远端提案已过期' : '远端提案已拒绝', result.reason ?? '远端派发未获确认。');
        return;
      }
      this.postProposalResult(task, title, deviceName, target.agentId, '远端提案已批准', '用户已在协作板批准。');
      await dispatchApproved(result.proposal.id).catch(() => undefined);
    }).catch(error => console.warn('[orchestration] Remote proposal result failed:', error));
    return pending;
  }

  private async prepareTarget(input: ProposalRequest, account: string) {
    if (!input.cwd) throw rejected('请选择共享 GitHub 仓库中的工作目录。');
    const evidence = await discoverProject(input.cwd);
    if (evidence.status !== 'resolved' || !evidence.repository || evidence.repositoryIdentity.provider !== 'github') {
      throw rejected('当前目录缺少可验证的 GitHub 仓库身份。');
    }
    const root = evidence.path;
    const project = await this.resolveProject(evidence.repository, evidence.repositoryIdentity, root, account);
    const target: RemoteTarget = { kind: 'remote', ...input.selection, projectId: project.id };
    const taskVersion = 'task' in input ? input.task.taskVersion ?? 1 : 1;
    if ((input.projectId && input.projectId !== target.projectId) ||
        (input.taskVersion !== undefined && input.taskVersion !== taskVersion)) {
      throw rejected('远端项目或任务版本已变更，请重新确认派发。');
    }
    const { deviceName } = this.assertAvailable(target);
    const baseCommit = await remoteBase(root, this.options.confirmUpstreamBase);
    const cwd = resolve(input.cwd);
    relativePath(cwd, root, root);
    return { root, cwd, target, deviceName, baseCommit, taskVersion };
  }

  private postProposalResult(task: OrchestrationTaskRecord, title: string, device: string, agent: string,
    subject: string, reason: string): void {
    const mailbox = 'run:' + task.runId;
    this.store.insertMessage({
      runId: task.runId, from: 'system', to: mailbox, type: 'status', kind: 'report',
      subject, body: `${title} · ${device} · ${agent}\n${reason}`, mentions: ['coordinator'],
      payload: JSON.stringify({ taskId: task.id }),
    });
    this.store.flushRemoteDispatch();
    this.notify(mailbox, 'status');
    this.emit('proposal:remote-result', task.runId);
  }

  private async resolveProject(
    repository: { provider: 'github'; canonicalUrl: string }, repositoryIdentity: StableRepositoryIdentity,
    path: string, account: string,
  ): Promise<HubEntity> {
    const { collaboration } = this.options;
    try {
      const result = await collaboration.send('project.resolve', { repositoryIdentity });
      if (result.status === 'sent') return result.value;
    } catch (error) {
      if (!(error instanceof HubHttpError) || error.code !== 'PROJECT_NOT_FOUND') throw error;
      if (!await this.options.confirmProjectCreation(repository.canonicalUrl)) throw rejected('用户未批准创建共享项目。');
      if (accountScope(collaboration.getStatus()) !== account) throw rejected('协作账号已变更。');
      const result = await collaboration.send('project.create', {
        config: { name: basename(path).slice(0, 80), repository, repositoryIdentity },
      });
      if (result.status === 'sent') return result.value;
    }
    throw rejected('无法核对 Hub 上的共享项目。');
  }

  private assertAvailable(target: RemoteTarget): RemoteAgentCandidate {
    const candidate = this.candidates(target.projectId).find(row =>
      row.deviceId === target.deviceId && row.agentId === target.agentId);
    if (!candidate || candidate.reason) throw rejected(candidate?.reason ?? '远端执行目标不可用。');
    return candidate;
  }

  dispatchRemote(taskId: string, target: RemoteTarget, approvalRef: string): Promise<OrchestrationDispatchRecord> {
    const approval = this.store.getRemoteDispatchApproval(approvalRef);
    const task = this.store.getTask(taskId);
    if (!approval || approval.taskId !== taskId || !sameTarget(approval.target, target) ||
        !task || (task.taskVersion ?? 1) !== approval.proposal.taskVersion ||
        (task.remoteProposal !== undefined && task.remoteProposal.status !== 'approved' &&
          !(task.remoteProposal.status === 'failed' && this.store.listDispatches().some(row => row.requestId === approval.requestId))) ||
        approval.account !== accountScope(this.options.collaboration.getStatus())) {
      return Promise.reject(rejected('远端派发需要当前任务和执行目标的用户批准。'));
    }
    const inFlight = this.sends.get(approval.requestId);
    if (inFlight) return inFlight;
    const job = this.send(approval).finally(() => this.sends.delete(approval.requestId));
    this.sends.set(approval.requestId, job);
    return job;
  }

  private async send(approval: RemoteDispatchApproval): Promise<OrchestrationDispatchRecord> {
    const { collaboration } = this.options;
    let proxy = this.store.listDispatches().find(row => row.requestId === approval.requestId);
    if (proxy?.hubTaskId || proxy && !ACTIVE_DISPATCH_STATUSES.has(proxy.status)) return proxy;
    if (!proxy) {
      this.assertAvailable(approval.target);
      proxy = this.store.createDispatchContext({
        taskId: approval.taskId, assigneeHandle: '', creator: approval.proposal.coordinatorPaneId,
        executionLocation: 'remote', requestId: approval.requestId, targetDeviceId: approval.target.deviceId,
        remoteAccount: approval.account, remoteState: 'offered', cliId: approval.target.agentId,
        model: approval.proposal.model, effort: approval.proposal.effort,
        baseCommit: String(approval.payload.baseCommit), ownsPane: false, ownsWorktree: false,
        repoRootPath: approval.repositoryPath,
      });
      this.store.flushRemoteDispatch();
      this.emit('dispatch:remote-offered', proxy.runId);
    }
    try {
      const result = await collaboration.send('dispatch.create', approval.payload, approval.requestId);
      if (result.status === 'sent') this.apply(proxy, result.value, true);
      if (result.status === 'pending-check') {
        this.store.updateRemoteDispatch(proxy.id, { remoteState: 'needs_reconciliation' });
      }
    } catch (error) {
      if (!(error instanceof HubHttpError)) throw error;
      this.fail(proxy, error.code ?? 'remote_dispatch_failed', error, 'dispatch');
      throw error;
    }
    return this.store.getDispatchContext(proxy.id)!;
  }

  private synchronize(): void {
    if (this.disposed) return;
    clearTimeout(this.pullRetryTimer);
    this.pullRetryTimer = undefined;
    this.nextPullRetryAt = Infinity;
    const { collaboration } = this.options;
    const status = collaboration.getStatus();
    const account = accountScope(status);
    const snapshot = collaboration.getSnapshot();
    for (const proxy of this.store.listDispatches()) {
      if (proxy.executionLocation !== 'remote' || !proxy.requestId || proxy.remoteState === 'released' ||
          proxy.remoteState === 'stopped') continue;
      if (!account || account !== proxy.remoteAccount) {
        if (this.store.updateRemoteDispatch(proxy.id, { remoteSyncStale: true })) this.emit('dispatch:remote-sync', proxy.runId);
        continue;
      }
      const online = status.connected && snapshot?.entities.device.some(d => d.id === proxy.targetDeviceId && d.online === true);
      const row = snapshot?.entities.task.find(task => task.requestId === proxy.requestId && task.sourceDeviceId === status.deviceId);
      const cancelled = collaboration.getDispatchCancellation(proxy.requestId);
      if (cancelled?.status === 'cancelled') {
        this.fail(proxy, 'worker_stopped', 'Hub 已确认作废。');
      } else if (cancelled?.status === 'pending' && (!row || row.status === 'offered')) {
        if (this.store.updateRemoteDispatch(proxy.id, { remoteState: 'needs_reconciliation', remoteSyncStale: !online })) {
          this.emit('dispatch:remote-sync', proxy.runId);
        }
      } else if (row && status.connected) {
        this.apply(proxy, row, Boolean(online));
      } else if (this.store.updateRemoteDispatch(proxy.id, { remoteSyncStale: !online })) {
        this.emit('dispatch:remote-sync', proxy.runId);
      }
    }
    this.emit('dispatch:remote-approvals');
    if (Number.isFinite(this.nextPullRetryAt)) {
      this.pullRetryTimer = setTimeout(() => this.synchronize(), Math.max(0, this.nextPullRetryAt - Date.now()));
      this.pullRetryTimer.unref?.();
    }
  }

  private issueMessage(error: unknown, kind: RemoteDispatchIssueKind): string {
    return remoteErrorMessage(error, REMOTE_DISPATCH_ISSUE_LABELS[kind] + '。', text => this.store.redactDispatchCredentials(text));
  }

  private postIssue(runId: string, targetDeviceId: string, agentId: string, kind: RemoteDispatchIssueKind,
    error: unknown, links: { dispatchId?: string; taskId?: string; taskTitle?: string }): void {
    const device = this.options.collaboration.getSnapshot()?.entities.device.find(row => row.id === targetDeviceId);
    const deviceName = typeof device?.name === 'string' ? device.name : targetDeviceId;
    const payload = JSON.stringify({ remoteDispatchIssue: { targetDeviceId, deviceName, agentId, kind, ...links } });
    const body = this.issueMessage(error, kind);
    if (!links.dispatchId && this.store.listBoardPosts(runId, { limit: 1, matches: post =>
      post.fromHandle === 'system' && post.body === body && post.payload === payload,
    }).length > 0) return;
    const mailbox = 'run:' + runId;
    this.store.insertMessage({
      runId, from: 'system', to: mailbox, type: 'status', kind: 'report',
      subject: REMOTE_DISPATCH_ISSUE_LABELS[kind] + ' · ' + deviceName + ' · ' + agentId,
      body, payload,
    });
    this.store.flushRemoteDispatch();
    this.notify(mailbox, 'status');
    this.emit('dispatch:remote-issue', runId);
  }

  private postDispatchIssue(proxy: OrchestrationDispatchRecord, kind: RemoteDispatchIssueKind, error: unknown): void {
    this.postIssue(proxy.runId, proxy.targetDeviceId ?? '', proxy.cliId ?? '', kind, error,
      { dispatchId: proxy.id, taskId: proxy.taskId });
  }

  private fail(proxy: OrchestrationDispatchRecord, code: string, error: unknown, kind?: 'dispatch' | 'execution'): void {
    const current = this.store.getDispatchContext(proxy.id);
    if (!current || !ACTIVE_DISPATCH_STATUSES.has(current.status)) return;
    this.store.updateRemoteDispatch(proxy.id, { remoteState: 'stopped' });
    const summary = this.issueMessage(error, kind ?? 'execution');
    this.store.failDispatch(proxy.id, code, { summary, forceFailTask: true });
    if (kind) this.postDispatchIssue(proxy, kind, summary);
    else this.emit('dispatch:remote-stopped', proxy.runId);
  }

  private apply(proxy: OrchestrationDispatchRecord, row: HubEntity, online: boolean): void {
    proxy = this.store.getDispatchContext(proxy.id) ?? proxy;
    if (row.revision < (proxy.remoteRevision ?? 0) ||
        typeof row.attemptId !== 'string' || proxy.attemptId && row.attemptId !== proxy.attemptId ||
        row.requestId !== proxy.requestId || row.targetDeviceId !== proxy.targetDeviceId) return;
    const offered = row.status === 'offered';
    const terminal = ['stopped', 'failed', 'rejected'].includes(String(row.status)) || offered && row.stopRequested === true;
    const latest = (row.snapshots as RemoteSnapshot[] | undefined)?.filter(item => item.attemptId === row.attemptId).at(-1);
    const remoteState = row.status === 'released' ? 'released' : terminal ? 'stopped' :
      row.releaseRequested || proxy.remoteState === 'release_pending' ? 'release_pending' :
      row.status === 'reconcile' || row.status === 'stop-unconfirmed' ? 'needs_reconciliation' :
      row.stopRequested || proxy.remoteState === 'stop_pending' ? 'stop_pending' :
      row.status === 'snapshot-ready' ? latest?.snapshotOid === proxy.remoteSnapshotOid && proxy.ownsWorktree
        ? 'delivered' : 'awaiting_pull' :
      offered ? 'offered' : 'running';
    const lastOutput = row.status === 'reconcile' && Array.isArray(row.output) ? row.output.at(-1) : undefined;
    const reconcileError = typeof lastOutput === 'string' ? this.issueMessage(lastOutput, 'reconcile') : undefined;
    const deliveryMessage = (row.deliveryError as { message?: unknown } | undefined)?.message;
    const deliveryError = !terminal && row.status !== 'released' && typeof deliveryMessage === 'string'
      ? this.issueMessage(deliveryMessage, 'push') : undefined;
    const changed = this.store.updateRemoteDispatch(proxy.id, {
      hubTaskId: row.id, attemptId: row.attemptId, remoteState, remoteSyncStale: !online,
      remoteRevision: row.revision,
      remoteControlEpoch: Number(row.controlEpoch ?? 0),
      remoteTakenOver: row.takenOver === true,
      remoteInputPrompt: remoteState === 'running' && row.status === 'running' &&
        typeof row.dispatchInputPrompt === 'string' ? row.dispatchInputPrompt : undefined,
      ...(ACTIVE_DISPATCH_STATUSES.has(proxy.status) ? { status: offered ? 'pending' as const : 'dispatched' as const } : {}),
      remoteDeliveryError: deliveryError,
      remoteReconcileError: reconcileError,
      ...(remoteState !== 'awaiting_pull' ? { remoteResultError: undefined, remotePullFailure: undefined } : {}),
      ...(Array.isArray(row.residualBranches) ? { remoteResidualBranches: row.residualBranches as string[] } : {}),
      ...(typeof row.remoteDispatchId === 'string' ? { remoteDispatchId: row.remoteDispatchId } : {}),
    });
    this.applyMessages(proxy, row);
    if (row.status === 'failed' || row.status === 'rejected') {
      const failure = row.dispatchFailure as { code: string; message: string } | undefined;
      this.fail(proxy, failure?.code ?? 'remote_worker_failed', failure?.message, 'execution');
    } else if (terminal) {
      this.fail(proxy, 'worker_stopped', row.stopReason === 'authorization-revoked' ? '授权已撤销' : '远端任务已停止。');
    } else if (row.status === 'released') {
      if (ACTIVE_DISPATCH_STATUSES.has(proxy.status)) this.store.failDispatch(proxy.id, 'worker_released', { forceFailTask: true });
      this.store.markDispatchReleased(proxy.id);
      this.store.flushRemoteDispatch();
      this.emit('dispatch:remote-released', proxy.runId);
    } else if (deliveryError && deliveryError !== proxy.remoteDeliveryError) {
      this.postDispatchIssue(proxy, 'push', deliveryError);
    } else if (reconcileError && reconcileError !== proxy.remoteReconcileError) {
      this.postDispatchIssue(proxy, 'reconcile', reconcileError);
    } else if (changed) this.emit('dispatch:remote-sync', proxy.runId);
    if (remoteState !== 'awaiting_pull' || !latest || this.pulls.has(proxy.id) || !this.currentResult(proxy, row, latest)) return;
    const failure = proxy.remotePullFailure;
    const sameSnapshot = failure && failure.attemptId === row.attemptId && failure.snapshotOid === latest.snapshotOid;
    if (!sameSnapshot || (failure.nextAt !== undefined && failure.nextAt <= Date.now())) {
      void this.performResultPull(proxy, row, latest, sameSnapshot ? failure.failures : 0);
    } else if (failure.nextAt !== undefined) {
      this.nextPullRetryAt = Math.min(this.nextPullRetryAt, failure.nextAt);
    }
  }

  private async performResultPull(proxy: OrchestrationDispatchRecord, row: HubEntity, latest: RemoteSnapshot, priorFailures: number): Promise<string | undefined> {
    this.pulls.add(proxy.id);
    try {
      await this.pull(proxy, row, latest);
    } catch (error) {
      if (!this.currentResult(proxy, row, latest)) return;
      const message = this.issueMessage(error, 'pull');
      const retryable = error instanceof RemoteResultFetchError;
      const delay = retryable ? PULL_RETRY_DELAYS_MS[priorFailures] : undefined;
      this.store.updateRemoteDispatch(proxy.id, {
        remoteResultError: message,
        remotePullFailure: {
          attemptId: String(row.attemptId), snapshotOid: latest.snapshotOid, failures: priorFailures + 1, retryable,
          nextAt: delay === undefined ? undefined : Date.now() + delay,
        },
      });
      const firstOrChanged = proxy.remoteResultError !== message;
      if (firstOrChanged) this.postDispatchIssue(proxy, 'pull', message);
      else this.emit('dispatch:remote-pull-error', proxy.runId);
      return message;
    } finally {
      this.pulls.delete(proxy.id);
      this.synchronize();
    }
  }

  private currentResult(proxy: OrchestrationDispatchRecord, row: HubEntity, result: RemoteSnapshot): boolean {
    const { collaboration } = this.options;
    if (this.disposed || accountScope(collaboration.getStatus()) !== proxy.remoteAccount || this.releases.has(proxy.id)) return false;
    const task = collaboration.getSnapshot()?.entities.task.find(item => item.id === row.id);
    return task?.status === 'snapshot-ready' && task.attemptId === row.attemptId && !task.releaseRequested && !task.stopRequested &&
      (task.snapshots as RemoteSnapshot[] | undefined)?.at(-1)?.snapshotOid === result.snapshotOid;
  }

  private async pull(proxy: OrchestrationDispatchRecord, row: HubEntity, result: RemoteSnapshot): Promise<void> {
    if (result.baseCommit !== proxy.baseCommit) throw rejected('远端成果基线与批准的 baseCommit 不一致。');
    const root = proxy.repoRootPath ?? this.store.getTask(proxy.taskId)?.worktreePath ?? this.options.getRepositoryPath?.();
    const project = this.options.collaboration.getSnapshot()?.entities.project.find(p => p.id === row.projectId);
    if (!root || !project) throw rejected('找不到原派发的本机仓库或共享项目。');
    const mount = await inspectProjectMount(project, root);
    await fetchResult(mount.path, proxy.requestId!, result, text => this.store.redactDispatchCredentials(text));
    if (!this.currentResult(proxy, row, result)) return;
    const key = createHash('sha256').update(proxy.id + ':' + result.snapshotOid).digest('hex').slice(0, 24);
    const branch = 'aha/worker/remote-mirror-' + key;
    const path = join(dirname(mount.path), basename(mount.path) + '.aha-worktrees', 'remote-mirror-' + key);
    const placement = await prepareWorkerWorktreePlacement({ baseCwd: mount.path, taskId: proxy.taskId,
      worktree: path, branch, baseBranch: result.snapshotOid, requireNewBranch: true });
    let installed = false;
    try {
      const diff = await inspectWorkerDiff({ worktreePath: path, baseCommit: result.baseCommit, maxDiffBytes: 4096 });
      if (diff.snapshotOid !== result.snapshotOid) throw rejected('镜像 worktree 未能核对完整 snapshotOid。');
      if (!this.currentResult(proxy, row, result)) return;
      const current = this.store.getDispatchContext(proxy.id)!;
      this.store.updateRemoteDispatch(proxy.id, {
        remoteState: 'delivered', remoteSnapshotOid: result.snapshotOid, remoteResultError: undefined, remotePullFailure: undefined,
        remoteMirrors: [...(current.remoteMirrors ?? []), { path, branch, oid: result.snapshotOid }],
        worktreePath: path, branch, baseCommit: result.baseCommit, repoRootPath: mount.path,
        ownsWorktree: placement.ownsWorktree, ownsBranch: placement.ownsBranch,
      });
      this.store.updateDispatchReviewState(proxy.id, {
        reviewStatus: 'none', reviewBatchId: null, reviewSnapshotOid: null, reviewBaseCommit: null, reviewFindings: [],
      });
      this.store.settleWorkerReport({ dispatchId: proxy.id, taskId: proxy.taskId, outcome: 'completed' });
      const next = diff.recommendedReviewTier === 'L0' ? '可集成当前 snapshot。' : '请在本机派发异构评审。';
      this.store.insertMessage({
        runId: proxy.runId, from: 'dispatch:' + proxy.id, to: 'run:' + proxy.runId,
        type: 'worker_done', kind: 'report', subject: '远端成果已拉取', body: next,
        payload: JSON.stringify({ dispatchId: proxy.id, taskId: proxy.taskId, outcome: 'completed' }),
        artifacts: { snapshotOid: result.snapshotOid, baseCommit: result.baseCommit, branch, worktreePath: path,
          commitsAhead: diff.commitsAhead, uncommittedCount: diff.uncommittedFiles.length,
          changedFiles: diff.changedFiles.slice(0, 20), changedFileCount: diff.changedFiles.length,
          reviewTier: diff.recommendedReviewTier, reviewTierReason: diff.tierReason, recommendedNextStep: next },
      });
      installed = true;
      this.store.flushRemoteDispatch();
      this.notify('run:' + proxy.runId, 'worker_done');
      this.emit('dispatch:remote-result', proxy.runId);
    } finally {
      if (!installed) await removeOwnedWorkerWorktree({
        worktreePath: path, repoRootPath: mount.path, deleteBranch: branch, expectedBranchOid: result.snapshotOid,
        allowSquashCasDelete: true,
      });
    }
  }

  private applyMessages(proxy: OrchestrationDispatchRecord, row: HubEntity): void {
    if (!Array.isArray(row.dispatchMessages)) return;
    const mailbox = `run:${proxy.runId}`;
    for (const entry of row.dispatchMessages as RemoteWorkerMessage[]) {
      if (entry.attemptId !== row.attemptId) continue;
      const id = 'remote-msg-' + createHash('sha256').update(proxy.id + ':' + entry.id).digest('hex');
      if (this.store.getMessageById(id)) continue;
      const type = entry.kind === 'question' ? 'question' : 'status';
      const from = `dispatch:${proxy.id}`;
      this.store.insertMessage({
        id, runId: proxy.runId, from, to: mailbox, type, body: entry.text, subject: entry.text.slice(0, 80),
        kind: entry.kind, mentions: ['coordinator'],
        payload: JSON.stringify({ dispatchId: proxy.id, taskId: proxy.taskId,
          ...(entry.kind === 'question' ? { remoteQuestionId: entry.id, options: entry.options } : { outcome: entry.outcome }),
        }),
      });
      if (entry.kind === 'question') this.store.createQuestion({
        messageId: id, runId: proxy.runId, dispatchId: proxy.id, fromHandle: from, toHandle: mailbox,
        question: entry.text, options: entry.options,
      });
      this.store.flushRemoteDispatch();
      this.notify(mailbox, type);
      this.emit('dispatch:remote-message', proxy.runId);
    }
  }
}
