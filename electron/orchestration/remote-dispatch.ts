import { createHash, randomUUID } from 'node:crypto';
import { basename, isAbsolute, relative, resolve, win32 } from 'node:path';
import { HubHttpError } from '../collaboration/connection.js';
import { sameRepositoryIdentity } from '../collaboration/local-project-access.js';
import { discoverProject, type StableRepositoryIdentity } from '../collaboration/project-identity.js';
import { assertHubCommand, type HubEntity } from '../collaboration/protocol.js';
import type { CollaborationService, CollaborationStatus } from '../collaboration/service.js';
import { runGitCommand } from '../git/git-exec.js';
import type { DispatchProposalManager } from './dispatch-proposals.js';
import { remoteAgentHandle, type RemoteAgentSelection, type RemoteTarget } from './dispatch-location-types.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import type { OrchestrationStore } from './orchestration-store.js';
import {
  OrchestrationError, type OrchestrationDispatchProposal, type OrchestrationDispatchRecord,
  type OrchestrationTaskRecord, type OrchestrationMessageType,
} from './orchestration-types.js';

export interface RemoteAgentCandidate extends RemoteAgentSelection {
  handle: string;
  deviceName: string;
  projectId?: string;
  online: boolean;
  authorized: boolean;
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
}

interface ProposalRequest {
  task: OrchestrationTaskRecord;
  selection: RemoteAgentSelection;
  from: string;
  cwd?: string;
  role?: string;
  model?: string;
  effort?: string;
  proposalId?: string;
  projectId?: string;
  taskVersion?: number;
  signal?: AbortSignal;
}

export interface RemoteWorkerMessage {
  id: string;
  kind: 'question' | 'report';
  text: string;
  options?: string[];
  outcome?: string;
  attemptId?: string;
}

type ProposalResult =
  | { dispatch: OrchestrationDispatchRecord }
  | { proposal: OrchestrationDispatchProposal; message: string };

export interface RemoteDispatchOptions {
  collaboration: CollaborationService;
  confirmProjectCreation(canonicalUrl: string): Promise<boolean>;
  confirmUpstreamBase?(baseCommit: string): Promise<boolean>;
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
  private readonly requests = new Map<string, Promise<ProposalResult>>();
  private readonly sends = new Map<string, Promise<OrchestrationDispatchRecord>>();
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

  dispose(): void { this.unsubscribe(); }

  async supplement(proxy: OrchestrationDispatchRecord, text: string, replyTo?: string): Promise<void> {
    const collaboration = this.options.collaboration;
    if (accountScope(collaboration.getStatus()) !== proxy.remoteAccount || !proxy.hubTaskId || !proxy.attemptId ||
        !proxy.remoteDispatchId || !text.trim()) throw rejected('远端执行尚未就绪，无法送达补充。');
    if (proxy.remoteState === 'stopped' || proxy.remoteState === 'stop_pending') {
      throw rejected('原执行已结束或正在停止。');
    }
    const requestId = replyTo ? 'a:' + createHash('sha256').update(proxy.attemptId + ':' + replyTo).digest('hex') : randomUUID();
    await collaboration.send('task.control', {
      taskId: proxy.hubTaskId, attemptId: proxy.attemptId, operation: 'supplement', text, ...(replyTo ? { replyTo } : {}),
    }, requestId);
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
      const agents = device.agents as { agentId: string; available: boolean; executionModes: string[] }[];
      return agents.filter(a => a.executionModes.includes('worker')).map(agent => ({
        deviceId: device.id, agentId: agent.agentId, deviceName: String(device.name ?? device.id),
        handle: remoteAgentHandle(device.id, agent.agentId), projectId, online, authorized, full,
        reason: !online ? '设备离线' : !device.acceptingTasks ? '设备已关闭接单' :
          !agent.available ? 'Agent 不可用' : !projectId ? '共享项目尚未建立' :
          !authorized ? 'B 未授权该项目' : binding?.allowRemotePush !== true ? 'B 未授权成果推送' :
          full ? '设备已满额' : undefined,
      }));
    });
  }

  propose(input: ProposalRequest): Promise<ProposalResult> {
    const key = JSON.stringify([input.task.id, input.selection, input.proposalId ?? null]);
    const inFlight = this.requests.get(key);
    if (inFlight) return inFlight;
    const job = this.prepare(input).finally(() => this.requests.delete(key));
    this.requests.set(key, job);
    return job;
  }

  private async prepare(input: ProposalRequest): Promise<ProposalResult> {
    const { task, selection, from } = input;
    const { collaboration } = this.options;
    const account = accountScope(collaboration.getStatus());
    if (!account || !collaboration.getStatus().connected) throw rejected('请先连接协作 Hub。');
    if (input.proposalId) {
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
    if (task.status !== 'ready') throw rejected('任务当前无法派发。');
    if (!input.cwd) throw rejected('请选择共享 GitHub 仓库中的工作目录。');
    const evidence = await discoverProject(input.cwd);
    if (evidence.status !== 'resolved' || !evidence.repository || evidence.repositoryIdentity.provider !== 'github') {
      throw rejected('当前目录缺少可验证的 GitHub 仓库身份。');
    }
    const project = await this.resolveProject(evidence.repository, evidence.repositoryIdentity, evidence.path, account);
    const target: RemoteTarget = { kind: 'remote', ...selection, projectId: project.id };
    const taskVersion = task.taskVersion ?? 1;
    if ((input.projectId && input.projectId !== target.projectId) ||
        (input.taskVersion !== undefined && input.taskVersion !== taskVersion)) {
      throw rejected('远端项目或任务版本已变更，请重新确认派发。');
    }
    this.assertAvailable(target);
    const baseCommit = await remoteBase(evidence.path, this.options.confirmUpstreamBase);
    const cwd = resolve(input.cwd);
    relativePath(cwd, evidence.path, evidence.path);
    const pathText = (value: string) => relativeText(value, evidence.path, cwd);
    const taskText = pathText(task.spec);
    const title = Array.from(pathText(task.taskTitle)).slice(0, 80).join('');
    const role = Array.from(pathText(input.role || task.displayName || 'worker')).slice(0, 80).join('');
    const context = task.taskContext;
    const files = context?.files?.map(file => relativePath(file, evidence.path, cwd));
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
    const held = await this.proposals.createHeldProposal({
      coordinatorPaneId: from, runId: task.runId, role, task: taskText,
      taskContext: context && {
        background: payload.taskContext?.context, constraints: payload.taskContext?.constraints,
        files, acceptance: payload.taskContext?.acceptance,
      },
      planSummary: title, requestedAgent: target.agentId, resolvedAgent: target.agentId,
      taskKind: 'implementation', worktree: true, model: payload.model, effort: payload.effort, terminal: null,
      targetDeviceId: target.deviceId, projectId: target.projectId, agentId: target.agentId, taskVersion,
    }, input.signal, proposal => {
      const current = this.store.requireTask(task.id);
      if ((current.taskVersion ?? 1) !== taskVersion || current.status !== 'ready' ||
          accountScope(collaboration.getStatus()) !== account) {
        throw rejected('任务或账号已变更，请重新确认派发。');
      }
      const approved = { ...payload, model: proposal.model, effort: proposal.effort };
      const requestId = randomUUID();
      assertHubCommand({ protocol: 2, action: 'dispatch.create', requestId, payload: approved });
      this.store.saveRemoteDispatchApproval({ proposal, taskId: task.id, target, account, requestId, payload: approved });
    });
    if (held.decision !== 'approved') {
      return { proposal: held.proposal, message: held.reason ?? '远端派发未获确认。' };
    }
    return { dispatch: await this.dispatchRemote(task.id, target, held.proposal.id) };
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

  private assertAvailable(target: RemoteTarget): void {
    const candidate = this.candidates(target.projectId).find(row =>
      row.deviceId === target.deviceId && row.agentId === target.agentId);
    if (!candidate || candidate.reason) throw rejected(candidate?.reason ?? '远端执行目标不可用。');
  }

  dispatchRemote(taskId: string, target: RemoteTarget, approvalRef: string): Promise<OrchestrationDispatchRecord> {
    const approval = this.store.getRemoteDispatchApproval(approvalRef);
    if (!approval || approval.taskId !== taskId || !sameTarget(approval.target, target) ||
        (this.store.requireTask(taskId).taskVersion ?? 1) !== approval.proposal.taskVersion ||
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
      this.store.failDispatch(proxy.id, error.code ?? 'remote_dispatch_failed', { summary: error.message, forceFailTask: true });
      this.emit('dispatch:remote-failed', proxy.runId);
      throw error;
    }
    return this.store.getDispatchContext(proxy.id)!;
  }

  private synchronize(): void {
    const { collaboration } = this.options;
    const status = collaboration.getStatus();
    const account = accountScope(status);
    const snapshot = collaboration.getSnapshot();
    for (const proxy of this.store.listDispatches()) {
      if (proxy.executionLocation !== 'remote' || !proxy.requestId || !ACTIVE_DISPATCH_STATUSES.has(proxy.status)) continue;
      if (!account || account !== proxy.remoteAccount) {
        if (this.store.updateRemoteDispatch(proxy.id, { remoteSyncStale: true })) this.emit('dispatch:remote-sync', proxy.runId);
        continue;
      }
      const online = status.connected && snapshot?.entities.device.some(d => d.id === proxy.targetDeviceId && d.online === true);
      const row = snapshot?.entities.task.find(task => task.requestId === proxy.requestId && task.sourceDeviceId === status.deviceId);
      const cancelled = collaboration.getDispatchCancellation(proxy.requestId);
      if (cancelled?.status === 'cancelled') {
        this.fail(proxy, 'REQUEST_CANCELLED', 'Hub 已确认作废。');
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
  }

  private fail(proxy: OrchestrationDispatchRecord, code: string, message: string): void {
    this.store.failDispatch(proxy.id, code, { summary: message, forceFailTask: true });
    this.emit('dispatch:remote-failed', proxy.runId);
  }

  private apply(proxy: OrchestrationDispatchRecord, row: HubEntity, online: boolean): void {
    proxy = this.store.getDispatchContext(proxy.id) ?? proxy;
    if (row.revision < (proxy.remoteRevision ?? 0) ||
        typeof row.attemptId !== 'string' || proxy.attemptId && row.attemptId !== proxy.attemptId ||
        row.requestId !== proxy.requestId || row.targetDeviceId !== proxy.targetDeviceId) return;
    const terminal = ['stopped', 'released', 'failed', 'rejected'].includes(String(row.status));
    const offered = row.status === 'offered';
    const remoteState = terminal ? 'stopped' : row.status === 'reconcile' ? 'needs_reconciliation' :
      row.status === 'snapshot-ready' ? 'awaiting_pull' : row.status === 'stop-unconfirmed' || row.stopRequested ? 'stop_pending' :
      offered ? 'offered' : 'running';
    const changed = this.store.updateRemoteDispatch(proxy.id, {
      hubTaskId: row.id, attemptId: row.attemptId, remoteState, remoteSyncStale: !online,
      remoteRevision: row.revision,
      status: offered ? 'pending' : 'dispatched',
      ...(typeof row.remoteDispatchId === 'string' ? { remoteDispatchId: row.remoteDispatchId } : {}),
    });
    this.applyMessages(proxy, row);
    if (terminal || offered && row.stopRequested === true) {
      const failure = row.dispatchFailure as { code: string; message: string } | undefined;
      this.fail(proxy, failure?.code ?? 'worker_stopped', failure?.message ?? '远端任务已停止。');
    } else if (changed) this.emit('dispatch:remote-sync', proxy.runId);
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
