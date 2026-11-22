import { dialog, ipcMain } from 'electron';
import { z } from 'zod';
import { getSettings, updateSettings } from '../store.js';
import type { CollaborationService } from '../collaboration/service.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from '../orchestration/orchestration-types.js';

const signInInput = z.object({
  hubUrl: z.string().max(2048), login: z.string().min(1).max(128), password: z.string().min(1).max(1024),
}).strict();
const deviceInput = z.object({ acceptingTasks: z.boolean(), maxConcurrency: z.number().int() }).strict();
const projectIdInput = z.string().min(1).max(160);
const authorizationInput = z.object({ projectId: projectIdInput, allowRemotePush: z.boolean().optional() }).strict();

export function registerCollaborationIpc(service: CollaborationService): void {
  const view = () => {
    const config = service.configuration.getDeviceConfig();
    return {
      status: service.getStatus(),
      configuredHubUrl: getSettings().collaboration?.hubUrl,
      acceptingTasks: config?.acceptingTasks ?? false,
      maxConcurrency: config?.maxConcurrency ?? 1,
      maxLocalWorkers: DEFAULT_MAX_ACTIVE_WORKERS,
      projects: service.configuration.listProjects(),
    };
  };
  ipcMain.handle('collaboration:get-state', () => view());
  ipcMain.handle('collaboration:sign-in', async (_event, value: unknown) => {
    const input = signInInput.parse(value);
    const status = await service.signIn(input.hubUrl, input.login, input.password);
    if (status.account) updateSettings({ collaboration: { ...status.account, enabled: true } });
    return view();
  });
  ipcMain.handle('collaboration:disconnect', () => {
    service.disconnect();
    const settings = getSettings().collaboration;
    if (settings) updateSettings({ collaboration: { ...settings, enabled: false } });
    return view();
  });
  ipcMain.handle('collaboration:configure-device', async (_event, value: unknown) => {
    const input = deviceInput.parse(value);
    await service.configuration.configureDevice(input.acceptingTasks, input.maxConcurrency);
    return view();
  });
  ipcMain.handle('collaboration:authorize-project', async (_event, value: unknown) => {
    const { projectId, allowRemotePush } = authorizationInput.parse(value);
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
        : '成果推送已关闭'].join('\n'),
    });
    if (confirmed.response !== 0) return view();
    const after = service.getStatus();
    if (before.deviceId !== after.deviceId || before.account?.hubUrl !== after.account?.hubUrl ||
        before.account?.ownerId !== after.account?.ownerId) throw new Error('授权期间协作账号或设备已变化');
    await service.configuration.authorizeProject(projectId, directory, allowRemotePush);
    return view();
  });
  ipcMain.handle('collaboration:revoke-project', async (_event, value: unknown) => {
    await service.configuration.revokeProject(projectIdInput.parse(value));
    return view();
  });
}
