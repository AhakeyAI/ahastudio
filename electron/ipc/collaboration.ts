import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { getSettings, updateSettings } from '../store.js';
import type { CollaborationService } from '../collaboration/service.js';
import { RemoteTerminalViewer } from '../collaboration/remote-terminal-view.js';
import { isRuntimeReply, type RemoteWorkerView, type RuntimeReply } from '../collaboration/peer-worker-runtime.js';
import type { RemoteDispatchLocation } from '../collaboration/types.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from '../collaboration/types.js';
import { listOutgoingTasks, outgoingTask } from '../collaboration/remote-task-view.js';
import { initializeLocalCollaborationRepository } from '../collaboration/repository-creation.js';
import { discoverProject } from '../collaboration/project-identity.js';
import { HubHttpError } from '../collaboration/connection.js';
import type { RemoteSwarmDispatch } from '../collaboration/remote-swarm-dispatch.js';

const signInInput = z.object({
  hubUrl: z.string().max(2048), login: z.string().min(1).max(128), password: z.string().min(1).max(1024),
}).strict();
const deviceInput = z.object({ acceptingTasks: z.boolean(), maxConcurrency: z.number().int().optional() }).strict();
const repositoryPreparationInput = z.object({
  enabled: z.boolean(), directory: z.string().trim().min(1).max(1024),
  allowRemotePush: z.boolean(), allowOriginApproval: z.boolean(),
}).strict();
const projectIdInput = z.string().min(1).max(160);
const authorizationInput = z.object({
  projectId: projectIdInput, allowRemotePush: z.boolean().optional(), allowOriginApproval: z.boolean().optional(),
  useExisting: z.boolean().optional(),
}).strict();

export function registerCollaborationIpc(
  service: CollaborationService,
  mainWindowId: () => number | null,
  settingsWindowId: () => number | null,
  listDevices?: RemoteSwarmDispatch['listDevices'],
): void {
  const view = () => {
    const config = service.configuration.getDeviceConfig();
    return {
      status: service.getStatus(),
      configuredHubUrl: getSettings().collaboration?.hubUrl,
      acceptingTasks: config?.acceptingTasks ?? false,
      maxConcurrency: config?.maxConcurrency ?? 1,
      maxLocalWorkers: DEFAULT_MAX_ACTIVE_WORKERS,
      projects: service.configuration.listProjects(),
      autoPrepare: service.configuration.getAutoPrepare(),
      remoteDevices: listDevices?.() ?? { devices: [] },
    };
  };
  const authorizeMain = mainWindowSenderPolicy(mainWindowId);
  const authorizeSettings = mainWindowSenderPolicy(settingsWindowId);
  const authorizeSettingsAction: typeof authorizeMain = event => !!event.senderFrame && event.senderFrame === event.sender.mainFrame &&
    (authorizeMain(event) || authorizeSettings(event));
  ipcMain.handle('collaboration:get-state', event => {
    if (!authorizeSettingsAction(event)) throw new Error('Unauthorized IPC sender');
    return view();
  });
  ipcMain.handle('collaboration:sign-in', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('Unauthorized IPC sender');
    const input = signInInput.parse(value);
    const status = await service.signIn(input.hubUrl, input.login, input.password);
    if (status.account) updateSettings({ collaboration: { ...status.account, enabled: true } });
    return view();
  });
  ipcMain.handle('collaboration:register-account', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStation 的设置窗口注册协作账号。');
    const input = signInInput.parse(value);
    const { status, recoveryCode, connectionError } = await service.registerAccount(input.hubUrl, input.login, input.password);
    try {
      if (status?.account) updateSettings({ collaboration: { ...status.account, enabled: true } });
      return { view: view(), recoveryCode, connectionError };
    } catch {
      return { recoveryCode, connectionError: '账号已创建，但客户端设置未保存。保存恢复码后，请重新登录。' };
    }
  });
  ipcMain.handle('collaboration:disconnect', event => {
    if (!authorizeSettingsAction(event)) throw new Error('Unauthorized IPC sender');
    service.disconnect();
    const settings = getSettings().collaboration;
    if (settings) updateSettings({ collaboration: { ...settings, enabled: false } });
    return view();
  });
  ipcMain.handle('collaboration:configure-device', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStation 的设置窗口设置远端接单。');
    const input = deviceInput.parse(value);
    await service.configuration.configureDevice(input.acceptingTasks, input.maxConcurrency);
    return view();
  });
  ipcMain.handle('collaboration:configure-auto-prepare', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) {
      throw new Error('请在 AhaStation 的设置窗口设置自动准备仓库。');
    }
    await service.configuration.configureAutoPrepare(repositoryPreparationInput.parse(value));
    return view();
  });
  ipcMain.handle('collaboration:authorize-project', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStation 的设置窗口授权协作项目。');
    const { projectId, allowRemotePush, allowOriginApproval, useExisting } = authorizationInput.parse(value);
    const before = service.getStatus();
    const project = service.configuration.listProjects().find(project => project.projectId === projectId);
    if (!before.deviceId || !project) throw new Error('请先选择共享仓库项目');
    const localBundle = project.provider === 'none';
    const selected = localBundle && !useExisting ? undefined :
      await dialog.showOpenDialog({ title: '选择本机 Git 仓库根目录', properties: ['openDirectory'] });
    if (selected?.canceled) return view();
    const directory = selected?.filePaths[0];
    const confirmed = await dialog.showMessageBox({
      type: 'question', buttons: ['授权', '取消'], defaultId: 1, cancelId: 1,
      message: '授权本机项目用于跨设备任务',
      detail: [project.canonicalUrl || project.name, directory ?? '在 AhaStation/repos 创建托管仓库', localBundle
        ? '通过协作连接同步基线与成果' : allowRemotePush
        ? '允许使用本机 Git 凭据推送成果到 aha/remote/ 分支'
        : '成果推送已关闭', allowOriginApproval ? '允许发起设备审批' : '只允许本机审批'].join('\n'),
    });
    if (confirmed.response !== 0) return view();
    const after = service.getStatus();
    if (before.deviceId !== after.deviceId || before.account?.hubUrl !== after.account?.hubUrl ||
        before.account?.ownerId !== after.account?.ownerId) throw new Error('授权期间协作账号或设备已变化');
    await service.configuration.authorizeProject(projectId, directory, allowRemotePush, allowOriginApproval);
    return view();
  });
  ipcMain.handle('collaboration:prepare-local-project', async event => {
    if (!authorizeSettingsAction(event)) throw new Error('Unauthorized IPC sender');
    const before = service.getStatus();
    if (!before.connected || !before.deviceId) throw new Error('请先连接跨设备协作账号。');
    const directory = await dialog.showOpenDialog({ title: '选择要共享的纯本地项目', properties: ['openDirectory'] });
    if (directory.canceled || !directory.filePaths[0]) return view();
    const path = directory.filePaths[0];
    const approved = await dialog.showMessageBox({
      type: 'question', buttons: ['授权并准备', '取消'], defaultId: 1, cancelId: 1,
      message: '准备纯本地共享项目', detail: path + '\n没有 Git 历史时会创建一个空的初始提交。',
    });
    if (approved.response !== 0) return view();
    const assertCurrent = () => {
      const now = service.getStatus();
      if (!now.connected || now.deviceId !== before.deviceId || now.account?.ownerId !== before.account?.ownerId ||
          now.account?.hubUrl !== before.account?.hubUrl) throw new Error('准备期间协作账号或设备已变化。');
    };
    assertCurrent();
    const prepared = await initializeLocalCollaborationRepository(path);
    const project = await discoverProject(prepared.path);
    if (project.status !== 'resolved' || project.repositoryIdentity.provider !== 'none') throw new Error('无法确认纯本地项目身份。');
    assertCurrent();
    const resolved = await service.send('project.resolve', { repositoryIdentity: project.repositoryIdentity }).catch(error => {
      if (error instanceof HubHttpError && error.code === 'PROJECT_NOT_FOUND') return undefined;
      throw error;
    });
    assertCurrent();
    const shared = resolved ?? await service.send('project.create', {
      config: { name: prepared.suggestedName.slice(0, 80), repositoryIdentity: project.repositoryIdentity },
    });
    if (shared.status !== 'sent') throw new Error('未能确认共享项目。');
    for (let retry = 0; retry < 20 &&
        !service.getSnapshot()?.entities.project.some(row => row.id === shared.value.id); retry++) {
      assertCurrent();
      await delay(100);
    }
    assertCurrent();
    await service.configuration.authorizeProject(shared.value.id, project.path, false, true);
    return view();
  });
  ipcMain.handle('collaboration:revoke-project', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStation 的设置窗口撤销协作项目。');
    await service.configuration.revokeProject(projectIdInput.parse(value));
    return view();
  });
}

export function registerRemoteTerminalIpc(
  service: CollaborationService,
  mainWindowId: () => number | null,
  getProxy: (id: string) => RemoteDispatchLocation | undefined,
  getSenderWindow = (sender: WebContents) => BrowserWindow.fromWebContents(sender),
  importStatus?: RemoteSwarmDispatch['importStatus'],
): void {
  const authorize = mainWindowSenderPolicy(mainWindowId);
  const id = z.string().uuid();
  const viewers = new Map<string, { sender: number; viewer: RemoteTerminalViewer }>();
  const watchedSenders = new Set<number>();
  let metricsWatch: { sender: WebContents; stop(): void; refresh(): void } | undefined;
  let metricsInput: { dispatchId: string; detailActive: boolean } | undefined;

  function watchMetrics(sender: WebContents) {
    if (metricsWatch?.sender === sender) return;
    metricsWatch?.stop();
    const owner = getSenderWindow(sender);
    if (!owner) return;

    const refresh = () => {
      if (metricsWatch?.sender !== sender) return;
      const input = metricsInput;
      const proxy = input ? getProxy(input.dispatchId) : undefined;
      const task = proxy?.hubTaskId ? service.getTask(proxy.hubTaskId) : undefined;
      if (!input || owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() ||
          !task || task.sourceDeviceId !== service.getStatus().deviceId ||
          task.targetDeviceId !== proxy?.targetDeviceId || task.attemptId !== proxy?.attemptId ||
          typeof task.targetDeviceId !== 'string' ||
          !['received', 'running', 'snapshot-ready'].includes(String(task.status)) || task.stopRequested || task.releaseRequested) {
        service.deviceMetrics.watch();
        return;
      }
      service.deviceMetrics.watch({ peer: task.targetDeviceId, taskId: task.id, detailActive: input.detailActive });
    };
    const navigation = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) stop();
    };
    const stop = () => {
      if (metricsWatch?.sender !== sender) return;
      metricsWatch = undefined;
      metricsInput = undefined;
      owner.off('hide', refresh).off('minimize', refresh).off('show', refresh).off('restore', refresh).off('closed', stop);
      sender.off('render-process-gone', stop).off('destroyed', stop).off('did-start-navigation', navigation);
      service.deviceMetrics.watch();
    };
    metricsWatch = { sender, stop, refresh };
    owner.on('hide', refresh).on('minimize', refresh).on('show', refresh).on('restore', refresh).once('closed', stop);
    sender.once('render-process-gone', stop).once('destroyed', stop).on('did-start-navigation', navigation);
  }
  const authorizeMetrics: typeof authorize = event => authorize(event) === true &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
  const dispatchId = z.string().min(1).max(160);
  handleSecure('collaboration:list-remote-tasks', {
    authorize: authorizeMetrics, handler: () => listOutgoingTasks(service, importStatus),
  });
  handleSecure('collaboration:remote-worker-control', {
    authorize: authorizeMetrics,
    schema: z.discriminatedUnion('operation', [
      z.object({ dispatchId, operation: z.literal('supplement'), text: z.string().trim().min(1).max(6000) }).strict(),
      z.object({ dispatchId, operation: z.enum(['stop', 'release']) }).strict(),
    ]),
    async handler(input) {
      const task = outgoingTask(service, input.dispatchId);
      if (!task || typeof task.attemptId !== 'string') throw new Error('找不到此远端任务。');
      if (input.operation === 'supplement' &&
          (!['running', 'snapshot-ready'].includes(String(task.status)) || task.stopRequested || task.releaseRequested)) {
        throw new Error('远端任务当前不可接收追问。');
      }
      await service.send('task.control', {
        taskId: task.id, attemptId: task.attemptId, operation: input.operation,
        ...(input.operation === 'supplement' ? { text: input.text, controlEpoch: Number(task.controlEpoch ?? 0) } : {}),
      });
      return { ok: true };
    },
  });
  const workerTask = (id: string) => {
    const proxy = getProxy(id);
    const task = proxy?.hubTaskId ? service.getTask(proxy.hubTaskId) : undefined;
    if (!task || task.transport !== 'peer' || task.attemptId !== proxy?.attemptId ||
        task.sourceDeviceId !== service.getStatus().deviceId || task.targetDeviceId !== proxy?.targetDeviceId ||
        typeof task.attemptId !== 'string' || typeof task.targetDeviceId !== 'string') throw new Error('找不到远端无头会话。');
    return { id: task.id, attemptId: task.attemptId, target: task.targetDeviceId,
      canSync: task.status !== 'released' && task.status !== 'offered',
      active: ['running', 'snapshot-ready'].includes(String(task.status)) && !task.stopRequested && !task.releaseRequested };
  };

  handleSecure('collaboration:device-metrics-watch', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId, detailActive: z.boolean() }).strict().nullable(),
    handler(input, { sender }) {
      if (!input) { metricsWatch?.stop(); return; }
      watchMetrics(sender);
      metricsInput = input;
      metricsWatch?.refresh();
    },
  });
  handleSecure('collaboration:remote-device-name', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId }).strict(),
    handler: ({ dispatchId }) => {
      const deviceId = getProxy(dispatchId)?.targetDeviceId;
      return deviceId ? service.getDeviceMetricsName(deviceId) : undefined;
    },
  });
  handleSecure('collaboration:device-metrics-latest', {
    authorize: authorizeMetrics, schema: z.object({ deviceId: z.string().min(1).max(80) }).strict(),
    handler: ({ deviceId }) => service.deviceMetrics.latest(deviceId),
  });

  handleSecure('collaboration:worker-view', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId, synchronize: z.boolean().optional() }).strict(),
    async handler(input): Promise<RemoteWorkerView> {
      const task = workerTask(input.dispatchId);
      const runtime = service.getPeerWorkerRuntime(task.id);
      const path = service.getPeerPath(task.target);
      const { generation } = service.getStatus();
      if (input.synchronize && generation !== undefined && task.canSync) {
        await service.sendPeerWorkerRuntime(task.id, task.attemptId, 'worker.timeline.sync',
          { format: 'sync', afterSeq: runtime?.sequence ?? 0 });
      }
      const cutoff = Date.now() - 100_000;
      return { active: task.active, timeline: runtime?.timeline, generation, path, detail: service.getWebRtcTransportDetail(task.target, path),
        approvals: task.active ? (runtime?.approvals ?? []).filter(row => Date.parse(row.createdAt) > cutoff) : [],
        questions: task.active ? (runtime?.questions ?? []).filter(row => Date.parse(row.createdAt) > cutoff) : [] };
    },
  });

  handleSecure('collaboration:worker-reply', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId, reply: z.custom<RuntimeReply>(isRuntimeReply) }).strict(),
    async handler(input) {
      const task = workerTask(input.dispatchId);
      const runtime = service.getPeerWorkerRuntime(task.id);
      const reply = input.reply;
      const pending = reply.kind === 'approval' ? runtime?.approvals.find(row => row.approvalId === reply.id) :
        runtime?.questions.find(row => row.requestId === reply.id);
      if (!task.active || !pending || Date.parse(pending.createdAt) <= Date.now() - 100_000) {
        throw new Error('远端请求已结束，无法回复。');
      }
      await service.sendPeerWorkerRuntime(task.id, task.attemptId, 'worker.runtime.reply', { reply });
      return { ok: true };
    },
  });

  handleSecure('collaboration:open-terminal-view', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId: z.string().min(1).max(160), viewerId: id }).strict(),
    handler({ dispatchId, viewerId }, event) {
      const proxy = getProxy(dispatchId);
      if (!proxy) throw new Error('找不到远端任务。');
      const sender = event.sender.id;
      if ([...viewers.values()].filter(entry => entry.sender === sender).length >= 4) {
        throw new Error('只读终端窗口已达上限。');
      }
      if (viewers.has(viewerId)) throw new Error('终端窗口标识已存在。');
      const contents = event.sender;
      viewers.set(viewerId, { sender, viewer: new RemoteTerminalViewer(service, proxy, page => {
        if (!contents.isDestroyed() && viewers.get(viewerId)?.sender === sender) {
          contents.send('collaboration:terminal-view', { viewerId, page });
        }
      }) });
      if (!watchedSenders.has(sender)) {
        watchedSenders.add(sender);
        event.sender.once('destroyed', () => {
          watchedSenders.delete(sender);
          for (const [id, entry] of viewers) {
            if (entry.sender !== sender) continue;
            viewers.delete(id);
            void entry.viewer.close();
          }
        });
      }
      return { ok: true, viewerId };
    },
  });

  handleSecure('collaboration:ack-terminal-view', {
    authorize: authorizeMetrics, schema: z.object({ viewerId: id, streamId: z.string().regex(/^[0-9a-f]{32}$/),
      sequence: z.string().regex(/^\d{1,20}$/) }).strict(),
    handler({ viewerId, streamId, sequence }, event) {
      const entry = viewers.get(viewerId);
      if (entry?.sender === event.sender.id) entry.viewer.acknowledge(streamId, sequence);
      return { ok: true };
    },
  });

  handleSecure('collaboration:close-terminal-view', {
    authorize: authorizeMetrics, schema: id,
    async handler(viewerId, event) {
      const entry = viewers.get(viewerId);
      if (entry?.sender === event.sender.id) {
        viewers.delete(viewerId);
        await entry.viewer.close();
      }
      return { ok: true };
    },
  });
}
