import { randomUUID } from 'node:crypto';
import type { CollaborationConfiguration } from './configuration.js';
import type { GitHubCli } from './github-cli.js';
import { prepareRepositoryDirectory, RepositoryPreparationError } from './repository-preparation.js';
import type { HubEntity, HubSnapshot } from './protocol.js';
import type { AutoPrepareSettings, CollaborationState, PreparationState } from './state.js';

export type PreparationScope = { key: string; snapshot: HubSnapshot; connected: boolean };

export class RepositoryPreparer {
  private readonly running = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    private readonly state: CollaborationState,
    private readonly configuration: CollaborationConfiguration,
    private readonly scope: () => PreparationScope | undefined,
    private readonly github: GitHubCli,
  ) {}

  synchronize(): void {
    const scope = this.scope();
    if (this.closed || !scope?.connected) return;
    const device = this.state.device(scope.key);
    const settings = device?.autoPrepare;
    if (!settings?.enabled) return;
    for (const project of scope.snapshot.entities.project ?? []) {
      if ((project.repository as { provider?: string } | undefined)?.provider !== 'github' ||
          device?.projects?.[project.id] || device?.preparations?.[project.id]) continue;
      const identity = JSON.stringify([scope.key, project.id]);
      if (this.running.has(identity)) continue;
      const job = this.prepare(scope.key, settings, project).catch(error => {
        console.warn('[collaboration] Repository preparation could not be settled:', error instanceof Error ? error.message : String(error));
      }).finally(() => this.running.delete(identity));
      this.running.set(identity, job);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.running.values());
  }

  private async prepare(key: string, settings: AutoPrepareSettings, project: HubEntity): Promise<void> {
    const projectId = project.id;
    const operationId = randomUUID();
    const current = (device = this.state.device(key)): void => {
      const scope = this.scope();
      if (this.closed || scope?.key !== key || !device?.autoPrepare?.enabled ||
          device.autoPrepare.revision !== settings.revision || device.projects?.[projectId] ||
          !scope.snapshot.entities.project?.some(row => row.id === projectId && row.revision === project.revision)) {
        throw new Error('自动准备已取消，协作身份、设置或项目授权已变化。');
      }
    };
    const write = (status: PreparationState['status'], details?: Partial<PreparationState>) =>
      this.state.updateDevice(key, device => {
        current(device);
        const records = device!.preparations ??= {};
        records[projectId] = {
          projectId, operationId, settingsRevision: settings.revision, status,
          bindingRevision: this.configuration.nextBindingRevision(projectId, device!),
          pendingReport: randomUUID(), ...details,
        };
        return device!;
      });

    try {
      await write('preparing');
      await this.configuration.flush();
      const path = await prepareRepositoryDirectory({
        project, directory: settings.directory, operationId, gitHubCli: this.github, current,
        recordStage: stageDirectory => this.state.updateDevice(key, device => {
          current(device);
          const old = device!.preparations?.[projectId];
          if (!old || old.operationId !== operationId) throw new Error('自动准备记录已变化。');
          old.stageDirectory = stageDirectory;
          return device!;
        }),
      });
      current();
      await this.configuration.authorizeProject(projectId, path, settings.allowRemotePush, settings.allowOriginApproval,
        { key, settingsRevision: settings.revision, operationId, projectRevision: project.revision });
    } catch (error) {
      try { current(); } catch { return; }
      const failure = error instanceof RepositoryPreparationError ? error :
        new RepositoryPreparationError('PREPARE_FAILED', '自动准备失败，请核对托管目录和 GitHub 登录。');
      await write('failed', { reasonCode: failure.code, reason: failure.message });
      await this.configuration.flush();
    }
  }
}
