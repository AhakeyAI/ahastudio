import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateLocalDirectoryPath } from '../git/git-exec.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from './types.js';
import { requireGitHubLogin, runGitHubCli, type GitHubCli } from './github-cli.js';
import { HubHttpError, type HubConnection, type HubLink } from './connection.js';
import { inspectProjectMount, sameProjectPath, sameRepositoryIdentity, type ProjectMount } from './local-project-access.js';
import { discardProjectSupplements } from './peer-dispatch-state.js';
import type { StableRepositoryIdentity } from './project-identity.js';
import { isSupplementCommand, type HubEntity, type HubSnapshot } from './protocol.js';
import type { AutoPrepareSettings, CollaborationState, DeviceConfig, LocalDevice, PreparationState, ProjectAuthorization } from './state.js';
import type { RepositoryIdentity } from './types.js';

const DEFAULT_AUTO_PREPARE: AutoPrepareSettings = {
  enabled: false, directory: join(homedir(), 'AhaStation', 'repos'),
  allowRemotePush: true, allowOriginApproval: true, revision: 0,
};

interface ConfigurationScope {
  key: string;
  snapshot?: HubSnapshot;
  connection: HubConnection;
  link?: HubLink;
}

export interface CollaborationProjectView {
  projectId: string;
  name: string;
  canonicalUrl: string;
  provider: 'none' | 'github';
  preparation?: Pick<PreparationState, 'status' | 'reason'>;
  binding?: { path: string; authorized: boolean; allowRemotePush: boolean; allowOriginApproval: boolean; revision: number; pending: boolean };
}

export class CollaborationConfiguration {
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly state: CollaborationState,
    private readonly scope: () => ConfigurationScope | undefined,
    private readonly agents: () => DeviceConfig['agents'],
    private readonly onRevoked: () => void,
    private readonly github: GitHubCli = runGitHubCli,
    private readonly bundleRoot = DEFAULT_AUTO_PREPARE.directory,
    readonly storage?: import('./storage.js').CollaborationStorage,
  ) {}

  getDeviceConfig(): DeviceConfig | undefined {
    const scope = this.scope();
    return scope ? this.state.device(scope.key)?.config : undefined;
  }

  getAutoPrepare(): AutoPrepareSettings {
    const scope = this.scope();
    const saved = scope && this.state.device(scope.key)?.autoPrepare;
    const settings = saved ?? DEFAULT_AUTO_PREPARE;
    return this.storage ? { ...settings, directory: join(this.storage.active, 'repos') } : { ...settings };
  }

  async configureAutoPrepare(input: Omit<AutoPrepareSettings, 'revision'>): Promise<AutoPrepareSettings> {
    const { key } = this.requireScope();
    const directory = validateLocalDirectoryPath(this.storage ? this.getAutoPrepare().directory : input.directory);
    if (!directory || typeof input.enabled !== 'boolean' || typeof input.allowRemotePush !== 'boolean' ||
        typeof input.allowOriginApproval !== 'boolean') throw new Error('自动准备设置无效，请使用本机绝对路径。');
    const previous = this.getAutoPrepare();
    if (input.enabled && !previous.enabled) await requireGitHubLogin(this.github);
    await this.state.updateDevice(key, device => {
      this.assertScope(key);
      if ((device?.autoPrepare?.revision ?? 0) !== previous.revision) throw new Error('自动准备设置已变化，请重新打开设置。');
      return { ...device!, autoPrepare: { ...input, directory, revision: (device?.autoPrepare?.revision ?? 0) + 1 } };
    });
    this.onRevoked();
    return this.getAutoPrepare();
  }

  isProjectRevoked(projectId: string): boolean {
    const scope = this.scope();
    const device = scope && this.state.device(scope.key);
    return device?.projects?.[projectId]?.authorized === false || device?.preparations?.[projectId]?.status === 'revoked';
  }

  getProjectGrant(projectId: string): ProjectAuthorization | undefined {
    const scope = this.scope();
    const grant = scope && this.state.device(scope.key)?.projects?.[projectId];
    return grant && structuredClone(grant);
  }

  listProjects(): CollaborationProjectView[] {
    const scope = this.scope();
    if (!scope) return [];
    const device = this.state.device(scope.key);
    return (scope.snapshot?.entities.project ?? []).flatMap(project => {
      const repository = project.repository as RepositoryIdentity | undefined;
      const identity = project.repositoryIdentity as StableRepositoryIdentity | undefined;
      if (repository?.provider !== 'github' && identity?.provider !== 'none') return [];
      const local = device?.projects?.[project.id];
      const prepared = device?.preparations?.[project.id];
      return [{
        projectId: project.id, name: String(project.name ?? project.id), canonicalUrl: repository?.canonicalUrl ?? '',
        provider: repository?.provider === 'github' ? 'github' : 'none',
        ...(prepared ? { preparation: { status: prepared.status, reason: prepared.reason } } : {}),
        binding: local && {
          path: local.mount.path, authorized: local.authorized, allowRemotePush: local.allowRemotePush,
          allowOriginApproval: local.allowOriginApproval === true,
          revision: local.revision, pending: Boolean(local.pendingReport),
        },
      }];
    });
  }

  async configureDevice(acceptingTasks: boolean | undefined, maxConcurrency?: number): Promise<DeviceConfig> {
    const capacityOnly = acceptingTasks === undefined && maxConcurrency !== undefined;
    if ((!capacityOnly && typeof acceptingTasks !== 'boolean') || (maxConcurrency !== undefined &&
        (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > DEFAULT_MAX_ACTIVE_WORKERS))) {
      throw new Error('接单设置或本机并发上限无效');
    }
    const { key } = this.requireScope();
    await this.state.updateDevice(key, device => {
      this.assertScope(key);
      const current = device!;
      let autoPrepare = current.autoPrepare;
      // The settings switch updates both policies in one write. Older callers may still set capacity separately.
      if (maxConcurrency === undefined) {
        const previous = autoPrepare ?? DEFAULT_AUTO_PREPARE;
        if (acceptingTasks && !previous.enabled) {
          autoPrepare = { ...previous, enabled: true, revision: previous.revision + 1 };
        } else if (!acceptingTasks && autoPrepare?.enabled) {
          autoPrepare = { ...autoPrepare, enabled: false, revision: autoPrepare.revision + 1 };
        }
      }
      return {
        ...current, autoPrepare, reportDeviceConfig: true,
        config: { ...current.config, acceptingTasks: acceptingTasks ?? current.config.acceptingTasks,
          maxConcurrency: maxConcurrency ?? current.config.maxConcurrency,
          agents: this.agents() },
      };
    });
    if (maxConcurrency === undefined) this.onRevoked();
    await this.flush();
    return this.state.device(key)!.config;
  }

  async ensureAcceptingAutoPrepare(key?: string): Promise<boolean> {
    const targetKey = key ?? this.scope()?.key;
    if (!targetKey) return false;
    const needsMigration = (device?: LocalDevice): boolean => {
      if (!device?.config.acceptingTasks) return false;
      const current = device.autoPrepare;
      return !current?.enabled || (!this.storage && current.directory === DEFAULT_AUTO_PREPARE.directory &&
        (!current.allowRemotePush || !current.allowOriginApproval));
    };
    if (!needsMigration(this.state.device(targetKey))) return false;
    let updated = false;
    await this.state.updateDevice(targetKey, device => {
      if (!needsMigration(device)) return device!;
      const previous = device!.autoPrepare ?? DEFAULT_AUTO_PREPARE;
      updated = true;
      return {
        ...device!,
        autoPrepare: { ...(this.storage ? previous : DEFAULT_AUTO_PREPARE), enabled: true, revision: previous.revision + 1 },
      };
    });
    if (updated && this.scope()?.key === targetKey) this.onRevoked();
    return updated;
  }

  async authorizeProject(
    projectId: string, directory: string | undefined, allowRemotePush = false, allowOriginApproval = false,
    preparation?: { key: string; settingsRevision: number; operationId: string; projectRevision: number },
  ): Promise<ProjectAuthorization> {
    if (typeof allowRemotePush !== 'boolean' || typeof allowOriginApproval !== 'boolean') throw new Error('项目授权设置无效');
    const scope = this.requireScope();
    const project = this.project(scope, projectId);
    const identity = project.repositoryIdentity as StableRepositoryIdentity | undefined;
    const mount = directory === undefined
      ? await this.managedMount(project, identity, scope)
      : await inspectProjectMount(project, directory);
    if (identity?.provider === 'none') allowRemotePush = false;
    let saved!: ProjectAuthorization;
    await this.state.updateDevice(scope.key, device => {
      this.assertScope(scope.key);
      const grants = device!.projects ??= {};
      const prepared = device!.preparations?.[projectId];
      if (preparation && (preparation.key !== scope.key ||
          preparation.settingsRevision !== device!.autoPrepare?.revision || !device!.autoPrepare.enabled ||
          prepared?.operationId !== preparation.operationId || prepared.status !== 'preparing' || grants[projectId] ||
          this.project(this.requireScope(), projectId).revision !== preparation.projectRevision)) {
        throw new Error('授权期间自动准备设置或项目已变化。');
      }
      if (Object.values(grants).some(grant => grant.projectId !== projectId && (grant.authorized || preparation) &&
          sameProjectPath(grant.mount.path, mount.path))) {
        throw new Error('本机路径已授权给其他共享项目');
      }
      saved = {
        projectId, mount, authorized: true, allowRemotePush, allowOriginApproval,
        ...(directory === undefined ? { managed: true } : {}),
        revision: this.nextBindingRevision(projectId, device!),
        pendingReport: randomUUID(),
      };
      grants[projectId] = saved;
      if (prepared) {
        prepared.status = 'ready';
        prepared.bindingRevision = saved.revision;
        delete prepared.pendingReport;
        delete prepared.reason;
        delete prepared.reasonCode;
        if (preparation) delete prepared.stageDirectory;
      }
      return device!;
    });
    await this.flush();
    return structuredClone(this.state.device(scope.key)?.projects?.[projectId] ?? saved);
  }

  private async managedMount(project: HubEntity, identity: StableRepositoryIdentity | undefined, scope: ConfigurationScope): Promise<ProjectMount> {
    if (!scope.link?.gitBundle || identity?.provider !== 'none' || !/^prj_[a-f0-9-]{36}$/.test(project.id)) {
      throw new Error('此项目无法创建托管 Git 仓库。');
    }
    const existingGrant = this.getProjectGrant(project.id);
    if (existingGrant?.managed) this.storage?.checkManaged(project.id, existingGrant.mount.path);
    const path = this.storage?.path('repos', 'local-' + project.id, true) ?? join(this.bundleRoot, 'local-' + project.id);
    const existing = await lstat(path).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing) {
      const mount = await inspectProjectMount(project, path);
      if (existing.isSymbolicLink() || !sameProjectPath(mount.path, path)) throw new Error('托管仓库路径已改变。');
      return mount;
    }
    return { path, commonDirectory: join(path, '.git'), repositoryIdentity: identity };
  }

  async revokeProject(projectId: string): Promise<ProjectAuthorization | undefined> {
    const { key } = this.requireScope();
    await this.state.updateDevice(key, device => {
      this.assertScope(key);
      const grant = device!.projects?.[projectId];
      const prepared = device!.preparations?.[projectId];
      if (!grant?.authorized && prepared && prepared.status !== 'revoked' && !grant) {
        prepared.bindingRevision = this.nextBindingRevision(projectId, device!);
        prepared.status = 'revoked';
        prepared.reason = '用户已撤销自动授权。';
        prepared.pendingReport = randomUUID();
        return device!;
      }
      if (!grant?.authorized) throw new Error('该项目没有当前本机授权');
      device!.projects![projectId] = {
        ...grant, authorized: false, allowRemotePush: false, allowOriginApproval: false,
        revision: this.nextBindingRevision(projectId, device!),
        pendingReport: randomUUID(),
      };
      device!.outbox = device!.outbox?.filter(({ command, supplementProjectId }) => {
        if (!isSupplementCommand(command)) return true;
        // Older outboxes did not store the project. Retire entries whose source task can no longer be identified.
        const owner = supplementProjectId ?? device!.snapshot?.entities.task.find(task =>
          task.id === command.payload.taskId && task.sourceDeviceId === device!.deviceId)?.projectId;
        return typeof owner === 'string' && owner !== projectId;
      });
      discardProjectSupplements(device!, projectId);
      if (prepared) {
        prepared.status = 'revoked';
        prepared.reason = '用户已撤销自动授权。';
        delete prepared.pendingReport;
      }
      return device!;
    });
    this.onRevoked();
    await this.flush();
    return this.state.device(key)?.projects?.[projectId];
  }

  async clearPreparationStage(projectId: string, key: string, operationId: string): Promise<void> {
    if (this.state.device(key)?.preparations?.[projectId]?.stageDirectory === undefined) return;
    await this.state.updateDevice(key, device => {
      const record = device?.preparations?.[projectId];
      if (record?.operationId === operationId) delete record.stageDirectory;
      return device!;
    });
  }

  async cancelInterruptedPreparation(projectId: string, key: string, operationId?: string): Promise<void> {
    if (!operationId) return;
    await this.state.updateDevice(key, device => {
      const record = device?.preparations?.[projectId];
      if (record?.operationId === operationId && record.status === 'preparing') {
        record.bindingRevision = this.nextBindingRevision(projectId, device!);
        record.status = 'cancelled';
        record.reason = '自动准备已取消。';
        record.pendingReport = randomUUID();
      }
      return device!;
    });
    if (this.scope()?.key === key) await this.flush();
  }

  async resolveProject(projectId: string): Promise<ProjectAuthorization> {
    const scope = this.requireScope();
    const grant = this.state.device(scope.key)?.projects?.[projectId];
    if (!grant?.authorized) throw new Error('该项目没有当前本机授权');
    if (grant.managed) this.storage?.checkManaged(projectId, grant.mount.path);
    const mount = await inspectProjectMount(this.project(scope, projectId), grant.mount.path);
    this.assertScope(scope.key);
    if (this.state.device(scope.key)?.projects?.[projectId]?.revision !== grant.revision ||
        !sameProjectPath(mount.path, grant.mount.path) ||
        !sameProjectPath(mount.commonDirectory, grant.mount.commonDirectory) ||
        !sameRepositoryIdentity(mount.repositoryIdentity, grant.mount.repositoryIdentity)) {
      throw new Error('本机项目身份或授权已变化');
    }
    return grant;
  }

  flush(): Promise<void> {
    const scope = this.scope();
    const job = this.pending.then(async () => {
      if (!scope?.link?.current() || this.scope()?.key !== scope.key) return;
      await this.publish(scope, scope.link);
    });
    this.pending = job.catch(() => {});
    return job;
  }

  waitForPending(): Promise<void> { return this.pending; }

  private async publish(scope: ConfigurationScope, link: HubLink): Promise<void> {
    const { key, connection } = scope;
    const device = this.state.device(key);
    if (!device) return;
    if (device.reportDeviceConfig || device.reportRecoveredConfig) {
      const config = device.reportRecoveredConfig ? device.config : { ...device.config, agents: this.agents() };
      for (let retry = 0; ; retry++) {
        const snapshot = await connection.snapshot(link);
        const row = snapshot.entities.device?.find(row => row.id === device.deviceId);
        if (!row || row.revoked) throw new Error('当前设备不可上报');
        if (!device.reportRecoveredConfig && row.acceptingTasks === config.acceptingTasks && row.maxConcurrency === config.maxConcurrency &&
            JSON.stringify(row.agents) === JSON.stringify(config.agents)) break;
        try {
          await connection.command({ protocol: 2, requestId: randomUUID(), action: 'device.update',
            payload: { config, expectedRevision: row.revision } }, link);
          if (device.reportRecoveredConfig) {
            await this.state.updateDevice(key, current => ({ ...current!, reportRecoveredConfig: undefined }));
          }
          break;
        } catch (error) {
          if (!(error instanceof HubHttpError) || error.status !== 409 || retry >= 2 || !link.current()) throw error;
        }
      }
    }
    for (const record of Object.values(device.preparations ?? {})) {
      if (!record.pendingReport || !link.current() || device.projects?.[record.projectId]) continue;
      const state = record.status === 'preparing' ? 'preparing' : record.status === 'failed' ? 'invalid' : 'unbound';
      await connection.command({
        protocol: 2, requestId: record.pendingReport, action: 'binding.report',
        payload: { schemaVersion: 1, projectId: record.projectId, deviceId: device.deviceId,
          bindingRevision: record.bindingRevision, state,
          reasonCode: record.status === 'revoked' ? 'REVOKED' :
            state === 'invalid' ? record.reasonCode ?? 'PREPARE_FAILED' : 'NOT_BOUND' },
      }, link);
      await this.state.updateDevice(key, current => {
        const latest = current!.preparations?.[record.projectId];
        if (latest?.pendingReport === record.pendingReport) delete latest!.pendingReport;
        return current!;
      });
    }
    for (const grant of Object.values(device.projects ?? {})) {
      if (!grant.pendingReport || !link.current()) continue;
      await connection.command({
        protocol: 2, requestId: grant.pendingReport, action: 'binding.report',
        payload: {
          schemaVersion: 1, projectId: grant.projectId, deviceId: device.deviceId,
          bindingRevision: grant.revision, state: grant.authorized ? 'ready' : 'unbound',
          allowRemotePush: grant.allowRemotePush, allowOriginApproval: grant.allowOriginApproval === true,
          ...(!grant.authorized ? { reasonCode: 'REVOKED' } : {}),
        },
      }, link);
      await this.state.updateDevice(key, current => {
        const latest = current!.projects?.[grant.projectId];
        if (latest && latest.pendingReport === grant.pendingReport) delete latest.pendingReport;
        return current!;
      });
    }
  }

  private requireScope(): ConfigurationScope {
    const scope = this.scope();
    if (!scope) throw new Error('未选择协作设备');
    return scope;
  }

  private assertScope(key: string): void {
    if (this.scope()?.key !== key) throw new Error('协作身份已改变');
  }

  private project(scope: ConfigurationScope, projectId: string): HubEntity {
    const project = scope.snapshot?.entities.project?.find(row => row.id === projectId);
    if (!project) throw new Error('未找到共享项目');
    return project;
  }

  nextBindingRevision(projectId: string, device: LocalDevice): number {
    const hub = this.scope()?.snapshot?.entities.binding?.find(binding =>
      binding.projectId === projectId && binding.deviceId === device.deviceId);
    return Math.max(device.projects?.[projectId]?.revision ?? 0, device.preparations?.[projectId]?.bindingRevision ?? 0,
      typeof hub?.bindingRevision === 'number' ? hub.bindingRevision : 0) + 1;
  }
}
