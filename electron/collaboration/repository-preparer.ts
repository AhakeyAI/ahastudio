import { randomUUID } from 'node:crypto';
import type { CollaborationConfiguration } from './configuration.js';
import type { GitHubCli } from './github-cli.js';
import { isPreparationNetworkFailure, prepareRepositoryDirectory, removePreparationStage, RepositoryPreparationError,
  type RepositoryClone } from './repository-preparation.js';
import type { HubEntity, HubSnapshot } from './protocol.js';
import type { AutoPrepareSettings, CollaborationState, PreparationState } from './state.js';

export type PreparationScope = { key: string; snapshot: HubSnapshot; connected: boolean; generation?: number;
  canReceiveBundle?(project: HubEntity): boolean };

type PreparationJob = {
  key: string;
  projectId: string;
  settingsRevision: number;
  controller: AbortController;
  promise: Promise<void>;
};

export class RepositoryPreparer {
  private readonly running = new Map<string, PreparationJob>();
  private connectionKey?: string;
  private readonly attempted = new Set<string>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly state: CollaborationState,
    private readonly configuration: CollaborationConfiguration,
    private readonly scope: () => PreparationScope | undefined,
    private readonly github: GitHubCli,
    private readonly clone: RepositoryClone,
  ) {}

  synchronize(): void {
    clearTimeout(this.retryTimer);
    const scope = this.scope();
    const device = scope && this.state.device(scope.key);
    const settings = device?.autoPrepare;
    for (const job of this.running.values()) {
      if (job.key !== scope?.key || !settings?.enabled || job.settingsRevision !== settings.revision ||
          device?.projects?.[job.projectId] || device?.preparations?.[job.projectId]?.status === 'revoked') {
        job.controller.abort();
      }
    }
    if (this.closed || !scope?.connected || !device || !settings) return;
    const connectionKey = JSON.stringify([scope.key, scope.generation]);
    if (connectionKey !== this.connectionKey) {
      this.connectionKey = connectionKey;
      this.attempted.clear();
    }
    let wakeAt = Infinity;
    for (const project of scope.snapshot.entities.project ?? []) {
      const local = (project.repositoryIdentity as { provider?: string } | undefined)?.provider === 'none';
      if (!local && (project.repository as { provider?: string } | undefined)?.provider !== 'github') continue;
      const identity = JSON.stringify([scope.key, project.id]);
      if (this.running.has(identity)) continue;
      const previous = device.preparations?.[project.id];
      const attempt = JSON.stringify([project.id, settings.revision]);
      const enabled = settings.enabled && (!local || device.config.acceptingTasks && scope.canReceiveBundle?.(project)) &&
        !device.projects?.[project.id] && previous?.status !== 'revoked';
      if (!enabled && !previous?.stageDirectory && previous?.status !== 'preparing') continue;
      if (enabled && previous?.status === 'failed' && previous.settingsRevision === settings.revision) {
        if (!previous.retryAt && (this.attempted.has(attempt) ||
            !['CREDENTIAL_MISSING', 'PREPARE_FAILED'].includes(previous.reasonCode ?? ''))) continue;
        if (previous.retryAt && previous.retryAt > Date.now()) {
          wakeAt = Math.min(wakeAt, previous.retryAt);
          continue;
        }
      }
      if (enabled) this.attempted.add(attempt);
      const controller = new AbortController();
      const promise = this.prepare(scope.key, settings, project, previous, Boolean(enabled), controller.signal, local).then(() => {
        this.running.delete(identity);
        this.synchronize();
      }, error => {
        this.running.delete(identity);
        console.warn('[collaboration] Repository preparation could not be settled:', error instanceof Error ? error.message : String(error));
      });
      this.running.set(identity, {
        key: scope.key, projectId: project.id, settingsRevision: settings.revision, controller, promise,
      });
    }
    if (Number.isFinite(wakeAt)) {
      this.retryTimer = setTimeout(() => this.synchronize(), Math.max(1, wakeAt - Date.now()));
      this.retryTimer.unref?.();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    const jobs = [...this.running.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(job => job.promise));
  }

  private async prepare(
    key: string, settings: AutoPrepareSettings, project: HubEntity, previous: PreparationState | undefined,
    enabled: boolean, signal: AbortSignal, local: boolean,
  ): Promise<void> {
    const projectId = project.id;
    const operationId = randomUUID();
    const failures = previous?.settingsRevision === settings.revision ? previous.failures ?? 0 : 0;
    const current = (device = this.state.device(key)): void => {
      signal.throwIfAborted();
      const scope = this.scope();
      if (this.closed || scope?.key !== key || !device?.autoPrepare?.enabled ||
          device.autoPrepare.revision !== settings.revision || device.projects?.[projectId] ||
          device.preparations?.[projectId]?.status === 'revoked' ||
          !scope.snapshot.entities.project?.some(row => row.id === projectId && row.revision === project.revision) ||
          (local && (!device.config.acceptingTasks || !scope.canReceiveBundle?.(project)))) {
        throw new Error('自动准备已取消，协作身份、设置或项目授权已变化。');
      }
    };
    const write = (status: PreparationState['status'], details?: Partial<PreparationState>) =>
      this.state.updateDevice(key, device => {
        current(device);
        const records = device!.preparations ??= {};
        records[projectId] = {
          projectId, operationId, settingsRevision: settings.revision, status, failures,
          bindingRevision: this.configuration.nextBindingRevision(projectId, device!),
          pendingReport: randomUUID(), ...details,
        };
        return device!;
      });

    if (previous?.stageDirectory) {
      await removePreparationStage(previous.stageDirectory, previous.operationId);
      await this.configuration.clearPreparationStage(projectId, key, previous.operationId);
    }
    if (!enabled) {
      await this.configuration.cancelInterruptedPreparation(projectId, key, previous?.operationId);
      return;
    }
    try {
      await write('preparing');
      await this.configuration.flush();
      if (local) {
        current();
        await this.configuration.authorizeProject(projectId, undefined, false, settings.allowOriginApproval,
          { key, settingsRevision: settings.revision, operationId, projectRevision: project.revision });
        return;
      }
      const path = await prepareRepositoryDirectory({
        project, directory: async claim => {
          const path = this.configuration.storage?.repositories(projectId, claim) ?? settings.directory;
          await this.configuration.storage?.flush();
          return path;
        },
        operationId, gitHubCli: this.github, clone: this.clone, signal, current,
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
      try { current(); }
      catch {
        const stage = this.state.device(key)?.preparations?.[projectId];
        if (stage?.operationId === operationId && stage.stageDirectory) {
          await removePreparationStage(stage.stageDirectory, operationId);
        }
        await this.configuration.clearPreparationStage(projectId, key, operationId);
        if (!this.closed) await this.configuration.cancelInterruptedPreparation(projectId, key, operationId);
        return;
      }
      const failure = error instanceof RepositoryPreparationError ? error :
        new RepositoryPreparationError('PREPARE_FAILED', '自动准备失败，请核对托管目录和 GitHub 登录。',
          !this.scope()?.connected || isPreparationNetworkFailure(error));
      const backoff = Math.min(300_000, 5_000 * (2 ** Math.min(failures, 6)));
      await write('failed', { reasonCode: failure.code, reason: failure.message, failures: failures + 1,
        ...(failure.retry ? { retryAt: Date.now() + backoff } : {}) });
      await this.configuration.flush().catch(error => {
        if (!failure.retry) throw error;
        // The retry is already on disk. A lost report must not stop the scheduler.
        console.warn('[collaboration] Repository preparation report will be retried:', error instanceof Error ? error.message : String(error));
      });
    }
  }
}
