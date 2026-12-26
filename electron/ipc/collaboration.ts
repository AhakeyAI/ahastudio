import { BrowserWindow, dialog, ipcMain, shell, type WebContents } from 'electron';
import { z } from 'zod';
import { realpath } from 'node:fs/promises';
import { runNetworkGitCommand, validateLocalDirectoryPath } from '../git/git-exec.js';
import { setTimeout as delay } from 'node:timers/promises';
import { getSettings, updateSettings } from '../store.js';
import type { CollaborationService } from '../collaboration/service.js';
import { RemoteTerminalViewer } from '../collaboration/remote-terminal-view.js';
import { isRuntimeReply, visibleTimeline, type RemoteWorkerView, type RuntimeReply } from '../collaboration/peer-worker-runtime.js';
import type { RemoteDispatchLocation } from '../collaboration/types.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from '../collaboration/types.js';
import { controlOutgoingTask, listOutgoingTasks, outgoingError, outgoingTask, receivedTaskState } from '../collaboration/remote-task-view.js';
import { createPrivateRepository, initializeLocalCollaborationRepository, readRepositoryPublication, repositorySetup, resumePrivateRepository } from '../collaboration/repository-creation.js';
import { runGitHubCli } from '../collaboration/github-cli.js';
import { sameProjectPath } from '../collaboration/local-project-access.js';
import { discoverProject } from '../collaboration/project-identity.js';
import { HubHttpError } from '../collaboration/connection.js';
import type { RemoteSwarmDispatch } from '../collaboration/remote-swarm-dispatch.js';

const signInInput = z.object({
  hubUrl: z.string().max(2048), login: z.string().min(1).max(128), password: z.string().min(1).max(1024),
}).strict();
const deviceInput = z.object({ acceptingTasks: z.boolean().optional(), maxConcurrency: z.number().int().optional() }).strict();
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
  workerHost?: Pick<import('../collaboration/remote-worker-host.js').RemoteWorkerHost, 'manage' | 'retryDelivery' | 'retainResult' | 'recoveryBranch' | 'hasRecoveryBranch'>,
): void {
  const view = async () => {
    const config = service.configuration.getDeviceConfig();
    return {
      status: service.getStatus(),
      storage: service.configuration.storage?.view(),
      configuredHubUrl: getSettings().collaboration?.hubUrl,
      acceptingTasks: config?.acceptingTasks ?? false,
      maxConcurrency: config?.maxConcurrency ?? 1,
      maxLocalWorkers: DEFAULT_MAX_ACTIVE_WORKERS,
      projects: service.configuration.listProjects(),
      autoPrepare: service.configuration.getAutoPrepare(),
      remoteDevices: listDevices?.() ?? { devices: [] },
      receivedTasks: (service.getSnapshot()?.entities.task ?? []).filter(task =>
        task.targetDeviceId === service.getStatus().deviceId && (task.receivedAt != null || task.status === 'offered') && typeof task.sourceDeviceId === 'string').map(task => ({
          attempt: String(task.attemptId), peer: task.transport === 'peer',
          ...receivedTaskState(task),
          project: String(service.getSnapshot()?.entities.project.find(row => row.id === task.projectId)?.name ?? task.projectId),
          id: task.id, title: String(task.taskTitle ?? task.id),
          status: task.deliveryError && task.status === 'running' ? 'pending' : String(task.status),
          source: service.getDeviceMetricsName(String(task.sourceDeviceId)) ?? String(task.sourceDeviceId),
          delivered: typeof task.snapshotRound === 'number' ? task.snapshotRound + 1 : Array.isArray(task.snapshots) ? task.snapshots.length : 0,
          error: outgoingError(task, 'dispatchFailure') ?? outgoingError(task, 'deliveryError'),
        })),
      pendingResults: workerHost && (await Promise.all((service.getSnapshot()?.entities.task ?? []).map(async task => {
        const code = (task.deliveryError as { code?: string })?.code;
        if (task.targetDeviceId !== service.getStatus().deviceId) return [];
        const retained = code === 'RESULT_RETAINED' && task.status === 'stopped';
        if (!retained && ((code !== 'RESULT_DELIVERY_FAILED' && code !== 'RESULT_NEEDS_DIRECT') || task.status !== 'running' ||
            !service.configuration.getProjectGrant(String(task.projectId))?.authorized)) return [];
        return [{ id: task.id, attempt: String(task.attemptId), name: retained ? task.id : String(task.taskTitle ?? task.id),
          recovery: retained ? workerHost.recoveryBranch(task) : undefined,
          saved: retained && await workerHost.hasRecoveryBranch(task).catch(() => false),
          waitingDirect: code === 'RESULT_NEEDS_DIRECT' && service.getPeerPath(String(task.sourceDeviceId)) === 'hub-ws-relay' }];
      }))).flat(),
    };
  };
  const authorizeMain = mainWindowSenderPolicy(mainWindowId);
  const authorizeSettings = mainWindowSenderPolicy(settingsWindowId);
  const authorizeSettingsAction: typeof authorizeMain = event => !!event.senderFrame && event.senderFrame === event.sender.mainFrame &&
    (authorizeMain(event) || authorizeSettings(event));
  ipcMain.handle('collaboration:storage', async (event, raw: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在设置中管理协作位置。');
    const storage = service.configuration.storage;
    if (!storage) throw new Error('协作位置不可用。');
    const { action, index } = z.object({
      action: z.enum(['choose', 'default', 'open', 'usage']), index: z.number().int().nonnegative().optional(),
    }).strict().parse(raw);
    if (action === 'usage') return storage.usage();
    if (action === 'open') {
      const path = storage.open(index);
      await storage.flush();
      const error = await shell.openPath(path);
      if (error) throw new Error(error);
      return;
    }
    const path = action === 'default' ? storage.defaultRoot : (await dialog.showOpenDialog({
      title: '选择专用空目录或原协作位置', properties: ['openDirectory', 'createDirectory'],
    })).filePaths[0];
    if (!path) return;
    const answer = await dialog.showMessageBox({
      type: 'question', message: '更改本机协作文件位置？', defaultId: 0, cancelId: 0, buttons: ['取消', '确认更改'],
      detail: path + '\n重启后用于新数据。已有任务、仓库和成果继续使用原位置，请保留原磁盘。',
    });
    if (answer.response === 1) {
      storage.select(path);
      await storage.flush();
    }
  });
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
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStudio 的设置窗口注册协作账号。');
    const input = signInInput.parse(value);
    const { status, recoveryCode, connectionError } = await service.registerAccount(input.hubUrl, input.login, input.password);
    try {
      if (status?.account) updateSettings({ collaboration: { ...status.account, enabled: true } });
      return { view: await view(), recoveryCode, connectionError };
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
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStudio 的设置窗口设置远端接单。');
    const input = deviceInput.parse(value);
    await service.configuration.configureDevice(input.acceptingTasks, input.maxConcurrency);
    return view();
  });
  ipcMain.handle('collaboration:configure-auto-prepare', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) {
      throw new Error('请在 AhaStudio 的设置窗口设置自动准备仓库。');
    }
    await service.configuration.configureAutoPrepare(repositoryPreparationInput.parse(value));
    return view();
  });
  ipcMain.handle('collaboration:authorize-project', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStudio 的设置窗口授权协作项目。');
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
      detail: [project.canonicalUrl || project.name, directory ?? '托管仓库目录：' + service.configuration.getAutoPrepare().directory, localBundle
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
    await service.configuration.authorizeProject(shared.value.id, project.path, false, false);
    return view();
  });
  ipcMain.handle('collaboration:manage-worker', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event) || !workerHost) throw new Error('Unauthorized IPC sender');
    const input = z.object({ id: projectIdInput, attempt: projectIdInput,
      operation: z.enum(['stop', 'verify', 'release']) }).strict().parse(value);
    await workerHost.manage(input.id, input.attempt, input.operation);
    return view();
  });
  ipcMain.handle('collaboration:retain-result', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event) || !workerHost) throw new Error('Unauthorized IPC sender');
    const input = z.object({ id: projectIdInput, attempt: projectIdInput }).strict().parse(value);
    await workerHost.retainResult(input.id, input.attempt);
    return view();
  });
  ipcMain.handle('collaboration:retry-delivery', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event) || !workerHost) throw new Error('Unauthorized IPC sender');
    const input = z.object({ id: projectIdInput, attempt: projectIdInput }).strict().parse(value);
    await workerHost.retryDelivery(input.id, input.attempt);
    return view();
  });
  ipcMain.handle('collaboration:revoke-project', async (event, value: unknown) => {
    if (!authorizeSettingsAction(event)) throw new Error('请在 AhaStudio 的设置窗口撤销协作项目。');
    await service.configuration.revokeProject(projectIdInput.parse(value));
    return view();
  });
}

export function registerPrivateRepositoryIpc(
  liveWindow: () => BrowserWindow | null,
  github = runGitHubCli,
  networkGit = runNetworkGitCommand,
): void {
  const mainSender = mainWindowSenderPolicy(() => liveWindow()?.webContents.id ?? null);
  const authorize: typeof mainSender = event => mainSender(event) === true &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
  const path = z.string().refine(value => validateLocalDirectoryPath(value) !== null);
  let selection: { cwd: string | null; sender: number } | undefined;
  let busy = false;
  handleSecure('collaboration:repository-directory', {
    authorize, schema: path.nullable(),
    handler(cwd, event) {
      if (selection?.cwd !== cwd || selection.sender !== event.sender.id) selection = { cwd, sender: event.sender.id };
    },
  });
  handleSecure('collaboration:repository-setup', {
    authorize, schema: path,
    async handler(cwd, event) {
      if (selection?.cwd !== cwd || selection.sender !== event.sender.id) return null;
      const plan = await repositorySetup(cwd);
      if (!plan || !sameProjectPath(await realpath(cwd), await realpath(plan.path))) return null;
      const publication = await readRepositoryPublication(plan.path);
      if (publication?.stage !== 'created' && (!plan.branch || plan.hasOrigin)) return null;
      return { suggestedName: plan.suggestedName, publication };
    },
  });
  handleSecure('collaboration:create-private-repository', {
    authorize, schema: z.union([
      z.object({ cwd: path, name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/) }).strict(),
      z.object({ cwd: path, resume: z.literal(true) }).strict(),
    ]),
    async handler(input, event) {
      const owner = liveWindow();
      const expected = selection;
      const frame = event.senderFrame;
      const assertCurrent = () => {
        if (!owner || owner.isDestroyed() || owner !== liveWindow() || !frame ||
            frame !== event.sender.mainFrame || expected !== selection ||
            expected?.sender !== event.sender.id || expected.cwd !== input.cwd) {
          throw new Error('当前窗口或项目目录已变化，请重新确认。');
        }
      };
      assertCurrent();
      if (busy) throw new Error('已有私有仓库发布操作正在进行。');
      busy = true;
      const invalidate = (navigation: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (navigation.isMainFrame && !navigation.isSameDocument) selection = undefined;
      };
      event.sender.on('did-start-navigation', invalidate);
      try {
        const confirm = async (message: string, detail: string, action: string) => {
          assertCurrent();
          const { response } = await dialog.showMessageBox(owner!, {
            type: 'question', message, detail, buttons: [action, '取消'], defaultId: 1, cancelId: 1, noLink: true,
          });
          return response === 0;
        };
        const publication = {
          cwd: input.cwd, github, networkGit, assertCurrent,
          confirmPush: (url: string, branch: string, commit: string) =>
            confirm('首次推送指定提交？', input.cwd + '\n' + url + '\n' + branch + '\n' + commit, '推送此提交'),
        };
        const result = 'resume' in input ? await resumePrivateRepository(publication) : await createPrivateRepository({
          ...publication, name: input.name,
          confirmCreate: url => confirm('创建私有 GitHub 仓库？', input.cwd + '\n' + url, '创建私有仓库'),
        });
        return { ok: true, ...result };
      } finally {
        event.sender.off('did-start-navigation', invalidate);
        busy = false;
      }
    },
  });
}

export function registerRemoteTerminalIpc(
  service: CollaborationService,
  mainWindowId: () => number | null,
  getProxy: (id: string) => RemoteDispatchLocation | undefined,
  getSenderWindow = (sender: WebContents) => BrowserWindow.fromWebContents(sender),
  importStatus?: RemoteSwarmDispatch['importStatus'],
  recover?: RemoteSwarmDispatch['recover'],
  reviews?: Pick<RemoteSwarmDispatch, 'resolveReview' | 'reviewRoot' | 'cleanReviews'>,
  settingsWindowId: () => number | null = () => null,
): void {
  const authorize = mainWindowSenderPolicy(mainWindowId);
  const id = z.string().uuid();
  const viewers = new Map<string, { sender: number; viewer: RemoteTerminalViewer }>();
  const watchedSenders = new Set<number>();
  let metricsWatch: { sender: WebContents; stop(): void; refresh(): void } | undefined;
  let metricsInput: { dispatchId: string; attemptId: string; detailActive: boolean } | undefined;
  const metricsTask = () => {
    const input = metricsInput;
    const status = service.getStatus();
    const proxy = input && getProxy(input.dispatchId);
    const task = proxy?.hubTaskId && outgoingTask(service, proxy.hubTaskId);
    if (!status.connected || !input || !task || task.attemptId !== input.attemptId ||
        task.attemptId !== proxy?.attemptId || task.targetDeviceId !== proxy?.targetDeviceId ||
        typeof task.targetDeviceId !== 'string' || !service.configuration.getProjectGrant(String(task.projectId))?.authorized ||
        !['received', 'running', 'snapshot-ready'].includes(String(task.status)) || task.stopRequested || task.releaseRequested) return;
    return { peer: task.targetDeviceId, taskId: task.id, detailActive: input.detailActive };
  };

  function watchMetrics(sender: WebContents) {
    if (metricsWatch?.sender === sender) return;
    metricsWatch?.stop();
    const owner = getSenderWindow(sender);
    if (!owner) return;

    const refresh = () => {
      if (metricsWatch?.sender !== sender) return;
      const task = metricsTask();
      if (!task || sender.id !== mainWindowId() || owner.isDestroyed()) {
        stop();
        return;
      }
      if (!owner.isVisible() || owner.isMinimized()) service.deviceMetrics.watch();
      else service.deviceMetrics.watch(task);
    };
    const navigation = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) stop();
    };
    const stop = () => {
      if (metricsWatch?.sender !== sender) return;
      metricsWatch = undefined;
      metricsInput = undefined;
      unsubscribe();
      owner.off('hide', refresh).off('minimize', refresh).off('show', refresh).off('restore', refresh).off('closed', stop);
      sender.off('render-process-gone', stop).off('destroyed', stop).off('did-start-navigation', navigation);
      service.deviceMetrics.watch();
    };
    const unsubscribe = service.subscribe(refresh);
    metricsWatch = { sender, stop, refresh };
    owner.on('hide', refresh).on('minimize', refresh).on('show', refresh).on('restore', refresh).once('closed', stop);
    sender.once('render-process-gone', stop).once('destroyed', stop).on('did-start-navigation', navigation);
  }
  const authorizeMetrics: typeof authorize = event => authorize(event) === true &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
  const dispatchId = z.string().min(1).max(160);
  const settings = mainWindowSenderPolicy(settingsWindowId);
  const manage: typeof authorize = event => authorizeMetrics(event) === true ||
    (settings(event) === true && !!event.senderFrame && event.senderFrame === event.sender.mainFrame);
  handleSecure('collaboration:review-root', {
    authorize: authorizeMetrics, handler: () => service.configuration.storage?.reviewRoots() ?? [reviews?.reviewRoot].filter(Boolean),
  });
  const cleaning = new Set<string>();
  handleSecure('collaboration:clean-reviews', {
    authorize: manage,
    schema: z.object({ dispatchId, attemptId: dispatchId, oid: z.string().regex(/^[a-f0-9]{40,64}$/) }).strict(),
    async handler({ dispatchId, attemptId, oid }, event) {
      if (!reviews) throw new Error('当前无法清理审查目录。');
      if (cleaning.has(dispatchId)) throw new Error('该任务的审查目录正在清理。');
      cleaning.add(dispatchId);
      try {
        const answer = await dialog.showMessageBox({ type: 'warning', defaultId: 0, cancelId: 0,
          buttons: ['取消', '清理旧目录'], message: '移除此任务的旧审查工作树？',
          detail: '请先关闭相关页签和外部编辑器。仅移除核验通过的旧目录，保留所有成果分支和本轮审查目录。',
        });
        if (!answer.response || manage(event) !== true) return;
        return await reviews.cleanReviews(dispatchId, attemptId, oid);
      } finally {
        cleaning.delete(dispatchId);
      }
    },
  });
  handleSecure('collaboration:resolve-review', {
    authorize: authorizeMetrics,
    schema: z.object({ dispatchId, attemptId: dispatchId, oid: z.string().regex(/^[a-f0-9]{40,64}$/),
      file: z.string().min(1).max(4096).optional() }).strict(),
    async handler({ dispatchId, attemptId, oid, file }) {
      if (!reviews) throw new Error('当前无法打开审查成果。');
      return reviews.resolveReview(dispatchId, attemptId, oid, file);
    },
  });
  handleSecure('collaboration:list-remote-tasks', {
    authorize: manage, handler: () => listOutgoingTasks(service, importStatus),
  });
  handleSecure('collaboration:remote-worker-control', {
    authorize: manage,
    schema: z.discriminatedUnion('operation', [
      z.object({ dispatchId, attemptId: dispatchId, operation: z.literal('recover'), token: z.string().min(1).max(512) }).strict(),
      z.object({ dispatchId, attemptId: dispatchId, operation: z.literal('supplement'), text: z.string().trim().min(1).max(6000) }).strict(),
      z.object({ dispatchId, attemptId: dispatchId, operation: z.enum(['stop', 'release']) }).strict(),
    ]),
    async handler(input, event) {
      if (input.operation === 'supplement' && authorizeMetrics(event) !== true) throw new Error('请从主窗口发送追问。');
      const location = getProxy(input.dispatchId);
      const task = outgoingTask(service, input.dispatchId);
      if (!location || location.hubTaskId !== task?.id || location.targetDeviceId !== task?.targetDeviceId ||
          location.attemptId !== input.attemptId) throw new Error('远端任务位置或尝试已变化。');
      if (input.operation === 'recover') {
        if (!recover) throw new Error('成果恢复不可用。');
        await recover(input.dispatchId, input.attemptId, input.token);
        return { ok: true };
      }
      await controlOutgoingTask(service, input.dispatchId, input.operation, undefined,
        input.operation === 'supplement' ? input.text : undefined, input.attemptId);
      return { ok: true };
    },
  });
  const workerTask = (id: string) => {
    const proxy = getProxy(id);
    const task = proxy?.hubTaskId ? outgoingTask(service, proxy.hubTaskId) : undefined;
    if (!service.getStatus().connected) throw new Error('正在等待 Hub 重新连接…');
    if (!task || !service.configuration.getProjectGrant(String(task.projectId))?.authorized ||
        task.transport !== 'peer' || task.attemptId !== proxy?.attemptId ||
        task.sourceDeviceId !== service.getStatus().deviceId || task.targetDeviceId !== proxy?.targetDeviceId ||
        typeof task.attemptId !== 'string' || typeof task.targetDeviceId !== 'string') throw new Error('找不到远端无头会话。');
    return { id: task.id, attemptId: task.attemptId, target: task.targetDeviceId,
      canSync: task.status !== 'released' && task.status !== 'offered',
      active: ['running', 'snapshot-ready'].includes(String(task.status)) && !task.stopRequested && !task.releaseRequested };
  };

  handleSecure('collaboration:device-metrics-watch', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId, attemptId: dispatchId, detailActive: z.boolean() }).strict().nullable(),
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
    handler: ({ deviceId }, { sender }) => metricsWatch?.sender === sender && metricsTask()?.peer === deviceId
      ? service.deviceMetrics.latest(deviceId) : undefined,
  });

  handleSecure('collaboration:worker-view', {
    authorize: authorizeMetrics, schema: z.object({ dispatchId, synchronize: z.boolean().optional() }).strict(),
    async handler(input): Promise<RemoteWorkerView> {
      const task = workerTask(input.dispatchId);
      const runtime = service.getPeerWorkerRuntime(task.id);
      const path = service.getPeerPath(task.target);
      const { generation } = service.getStatus();
      if (input.synchronize && generation !== undefined && task.canSync) {
        const sequence = runtime?.timeline ? runtime.sequence : undefined;
        await service.sendPeerWorkerRuntime(task.id, task.attemptId, 'worker.timeline.sync',
          { format: 'sync', afterSeq: sequence && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0 });
      }
      const cutoff = Date.now() - 90_000;
      return { active: task.active, timeline: visibleTimeline(runtime), generation, path, detail: service.getWebRtcTransportDetail(task.target, path),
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
      if (!task.active || !pending || Date.parse(pending.createdAt) <= Date.now() - 90_000) {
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
      const task = proxy?.hubTaskId ? outgoingTask(service, proxy.hubTaskId) : undefined;
      if (!proxy || !task || !service.configuration.getProjectGrant(String(task.projectId))?.authorized) {
        throw new Error('找不到此远端任务或项目授权已撤销。');
      }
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
        const navigation = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
          if (event.isMainFrame && !event.isSameDocument) stop();
        };
        const stop = () => {
          contents.off('destroyed', stop).off('render-process-gone', stop).off('did-start-navigation', navigation);
          watchedSenders.delete(sender);
          for (const [id, entry] of viewers) {
            if (entry.sender !== sender) continue;
            viewers.delete(id);
            void entry.viewer.close();
          }
        };
        contents.once('destroyed', stop).once('render-process-gone', stop).on('did-start-navigation', navigation);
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
