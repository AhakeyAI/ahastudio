import { dialog, ipcMain } from 'electron';
import { z } from 'zod';
import { getSettings, updateSettings } from '../store.js';
import type { CollaborationService } from '../collaboration/service.js';
import { RemoteTerminalViewer } from '../collaboration/remote-terminal-view.js';
import type { OrchestrationDispatchLocationFields } from '../orchestration/dispatch-location-types.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';
import type { RemoteWorkerService } from '../orchestration/remote-worker.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from '../orchestration/orchestration-types.js';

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
}).strict();

export function registerCollaborationIpc(
  service: CollaborationService,
  remoteWorkers: () => RemoteWorkerService | undefined,
  mainWindowId: () => number | null,
  settingsWindowId: () => number | null,
): void {
  const paneId = z.string().min(1).max(160);
  const transcriptSenders = new Set<number>();
  ipcMain.handle('collaboration:get-pane-control', (_event, value: unknown) =>
    remoteWorkers()?.getPaneControl(paneId.parse(value)));
  ipcMain.handle('collaboration:set-takeover', async (_event, value: unknown) => {
    const input = z.object({ ptyId: paneId, takenOver: z.boolean() }).strict().parse(value);
    const workers = remoteWorkers();
    if (!workers) throw new Error('远端 Worker 服务尚未就绪。');
    return workers.setTakeover(input.ptyId, input.takenOver);
  });
  ipcMain.handle('collaboration:begin-transcript', (event, value: unknown) => {
    const { ptyId, id } = z.object({ ptyId: paneId, id: z.string().uuid() }).strict().parse(value);
    const senderId = event.sender.id;
    if (!transcriptSenders.has(senderId)) {
      transcriptSenders.add(senderId);
      event.sender.once('destroyed', () => {
        transcriptSenders.delete(senderId);
        remoteWorkers()?.clearTranscripts(senderId);
      });
    }
    return remoteWorkers()?.beginTranscript(ptyId, senderId + ':' + id) ?? false;
  });
  ipcMain.handle('collaboration:finish-transcript', (event, value: unknown) => {
    remoteWorkers()?.finishTranscript(event.sender.id + ':' + z.string().uuid().parse(value));
  });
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
      publicationFailures: remoteWorkers()?.listPublicationFailures() ?? [],
    };
  };
  ipcMain.handle('collaboration:get-state', () => view());
  ipcMain.handle('collaboration:sign-in', async (_event, value: unknown) => {
    const input = signInInput.parse(value);
    const status = await service.signIn(input.hubUrl, input.login, input.password);
    if (status.account) updateSettings({ collaboration: { ...status.account, enabled: true } });
    return view();
  });
  const authorizeMain = mainWindowSenderPolicy(mainWindowId);
  const authorizeSettings = mainWindowSenderPolicy(settingsWindowId);
  const authorizeSettingsAction: typeof authorizeMain = event => authorizeMain(event) || authorizeSettings(event);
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
  ipcMain.handle('collaboration:disconnect', () => {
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
  ipcMain.handle('collaboration:authorize-project', async (_event, value: unknown) => {
    const { projectId, allowRemotePush, allowOriginApproval } = authorizationInput.parse(value);
    const before = service.getStatus();
    const project = service.configuration.listProjects().find(project => project.projectId === projectId);
    if (!before.deviceId || !project) throw new Error('请先选择共享仓库项目');
    const selected = await dialog.showOpenDialog({ title: '选择本机 Git 仓库根目录', properties: ['openDirectory'] });
    if (selected.canceled) return view();
    const directory = selected.filePaths[0];
    const confirmed = await dialog.showMessageBox({
      type: 'question', buttons: ['授权', '取消'], defaultId: 1, cancelId: 1,
      message: '授权本机项目用于跨设备任务',
      detail: [project.canonicalUrl, directory, allowRemotePush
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
  ipcMain.handle('collaboration:revoke-project', async (_event, value: unknown) => {
    await service.configuration.revokeProject(projectIdInput.parse(value));
    return view();
  });
  ipcMain.handle('collaboration:retry-publication', async (_event, value: unknown) => {
    const { taskId, attemptId } = z.object({ taskId: projectIdInput, attemptId: projectIdInput }).strict().parse(value);
    const workers = remoteWorkers();
    if (!workers) throw new Error('远端 Worker 服务尚未就绪。');
    await workers.retryPublication(taskId, attemptId);
    return view();
  });
}

export function registerRemoteTerminalIpc(
  service: CollaborationService,
  mainWindowId: () => number | null,
  getProxy: (id: string) => OrchestrationDispatchLocationFields | undefined,
): void {
  const authorize = mainWindowSenderPolicy(mainWindowId);
  const id = z.string().uuid();
  const viewers = new Map<string, { sender: number; viewer: RemoteTerminalViewer }>();
  const watchedSenders = new Set<number>();

  handleSecure('collaboration:open-terminal-view', {
    authorize, schema: z.object({ dispatchId: z.string().min(1).max(160), viewerId: id }).strict(),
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
    authorize, schema: z.object({ viewerId: id, streamId: z.string().regex(/^[0-9a-f]{32}$/),
      sequence: z.string().regex(/^\d{1,20}$/) }).strict(),
    handler({ viewerId, streamId, sequence }, event) {
      const entry = viewers.get(viewerId);
      if (entry?.sender === event.sender.id) entry.viewer.acknowledge(streamId, sequence);
      return { ok: true };
    },
  });

  handleSecure('collaboration:close-terminal-view', {
    authorize, schema: id,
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
