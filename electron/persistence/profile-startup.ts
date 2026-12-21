import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  applyPendingRestore, BackupError, listBackups, prepareRestore, requestRestore, type BackupManifest, type OpenForRestore,
} from './profile-backup.js';
import { SCHEMA_VERSION } from './sqlite/schema-version.js';
import { isProfileContent, kinds, upgradeDirName, type Kind } from './sqlite/layout.js';
import { copyRedactedLogs } from '../diagnostics/runtime-diagnostics.js';

// Startup recovery (docs/sqlite-storage.md). Everything here runs in the main process without SQLite:
// diagnostics only read the Profile's own files (never anything else under <userData>), and nothing
// is created, repaired or deleted unless the person picked that action.

export const BACKUP_SCOPE_NOTE = '备份包含两个数据库、记忆文件、Shared Space 与附件；不包含 Git 工作树与仓库，也不包含各 CLI 自己保存的会话历史。';

export interface DatabaseDiagnostics {
  present: boolean;
  size?: number;
  header?: 'sqlite' | 'not-sqlite' | 'unreadable';
  /** From the file header; a commit still in the WAL may hold a newer value. */
  userVersion?: number;
  sidecars: Record<string, number>;
}

export interface ProfileDiagnostics {
  checkedAt: number;
  profileRoot: string;
  supportedSchema: number;
  exists: boolean;
  /** Nothing but a lock or a manifest temp: the only state in which a new Profile may be created. */
  empty: boolean;
  /** A directory that exists but could not be listed is not an empty Profile. */
  directoryError?: string;
  entries: string[];
  manifest: { state: string; profileId?: string; upgrade?: { from: number; to: number; backup: string } } | { error: string } | null;
  databases: Record<Kind, DatabaseDiagnostics>;
  upgrade: string[];
  backups: Array<{ id: string; createdAt: number; complete: boolean; schemaVersion?: number; dir: string }>;
}

async function header(path: string): Promise<Pick<DatabaseDiagnostics, 'header' | 'userVersion'>> {
  try {
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(100);
      const { bytesRead } = await handle.read(buf, 0, 100, 0);
      if (bytesRead < 100 || buf.toString('latin1', 0, 16) !== 'SQLite format 3\0') return { header: 'not-sqlite' };
      return { header: 'sqlite', userVersion: buf.readUInt32BE(60) };
    } finally { await handle.close(); }
  } catch { return { header: 'unreadable' }; }
}

async function database(path: string): Promise<DatabaseDiagnostics> {
  const info = await lstat(path).catch(() => null);
  const sidecars: Record<string, number> = {};
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const side = await lstat(path + suffix).catch(() => null);
    if (side) sidecars[suffix] = side.size;
  }
  if (!info?.isFile()) return { present: false, sidecars };
  return { present: true, size: info.size, ...await header(path), sidecars };
}

async function manifestSummary(dir: string): Promise<ProfileDiagnostics['manifest']> {
  let text: string;
  try { text = await readFile(join(dir, 'profile.json'), 'utf8'); } catch { return null; }
  try {
    const raw = JSON.parse(text) as { state?: unknown; profileId?: unknown; upgrade?: { from?: unknown; to?: unknown; backup?: unknown } };
    const upgrade = raw.upgrade && typeof raw.upgrade === 'object'
      ? { from: Number(raw.upgrade.from), to: Number(raw.upgrade.to), backup: String(raw.upgrade.backup) } : undefined;
    return { state: String(raw.state), ...(typeof raw.profileId === 'string' ? { profileId: raw.profileId } : {}), ...(upgrade ? { upgrade } : {}) };
  } catch { return { error: '无法解析 profile.json' }; }
}

/** Read-only look at the Profile directory and its backups. Never creates the directory. */
export async function diagnoseProfile(profileRoot: string, backupsRoot = join(profileRoot, 'backups')): Promise<ProfileDiagnostics> {
  const listing: { entries?: string[]; error?: NodeJS.ErrnoException } = await readdir(profileRoot)
    .then(entries => ({ entries: entries.sort() })).catch(error => ({ error }));
  const entries = listing.entries ?? null;
  const directoryError = listing.error && listing.error.code !== 'ENOENT'
    ? `${listing.error.code ?? 'ERROR'}: ${listing.error.message}` : undefined;
  const databases = {} as Record<Kind, DatabaseDiagnostics>;
  for (const kind of kinds) databases[kind] = await database(join(profileRoot, `${kind}.db`));
  return {
    checkedAt: Date.now(),
    profileRoot,
    supportedSchema: SCHEMA_VERSION,
    exists: entries !== null,
    empty: listing.error?.code === 'ENOENT' || (entries !== null && !entries.some(isProfileContent)),
    ...(directoryError ? { directoryError } : {}),
    entries: entries ?? [],
    manifest: entries ? await manifestSummary(profileRoot) : null,
    databases,
    upgrade: (await readdir(join(profileRoot, upgradeDirName)).catch(() => [])).sort(),
    backups: (await listBackups(backupsRoot)).map(g => ({
      id: g.id, createdAt: g.manifest.createdAt, complete: g.manifest.complete, schemaVersion: g.manifest.schemaVersion, dir: g.dir,
    })),
  };
}

export type StartupProblem = 'missing' | 'corrupt' | 'invalid' | 'incompatible' | 'upgrade-failed' | 'busy' | 'permission'
  | 'disk-full' | 'io' | 'restore' | 'initialization' | 'unknown';

export function classifyStartupError(error: unknown, diagnostics?: ProfileDiagnostics): StartupProblem {
  if (error instanceof BackupError) return 'restore';
  const code = (error as { code?: unknown })?.code;
  if (code === 'BUSY') return 'busy';
  const manifest = diagnostics?.manifest && 'state' in diagnostics.manifest ? diagnostics.manifest : undefined;
  const upgrading = manifest?.state === 'upgrading';
  // A database missing mid-upgrade (or mid-rollback) is still rolled back as a group, when this build
  // can verify the pre-upgrade backup; one missing under a newer build's upgrade stays `missing`.
  const rollbackable = upgrading && manifest.upgrade !== undefined && (manifest.upgrade.to <= SCHEMA_VERSION
    || (manifest.upgrade.from <= SCHEMA_VERSION && diagnostics!.upgrade.includes(manifest.upgrade.backup)));
  if (code === 'UPGRADE_FAILED' || (upgrading && (code !== 'MISSING' || rollbackable))) return 'upgrade-failed';
  switch (code) {
    case 'MISSING': return 'missing';
    case 'CORRUPT': return 'corrupt';
    case 'INVALID_PROFILE': case 'INVALID_SNAPSHOT': case 'RESTORE_REQUIRED': return 'invalid';
    case 'INCOMPATIBLE': return 'incompatible';
    case 'PERMISSION': return 'permission';
    case 'DISK_FULL': return 'disk-full';
    case 'IO': return 'io';
    default: return 'unknown';
  }
}

export interface ProblemText { title: string; message: string; detail: string }

const KEEP = 'AhaStudio 不会用空数据库覆盖你的工作区，也不会删除任何现有文件。';

export function describeStartup(kind: StartupProblem | 'first-start' | 'newer'): ProblemText {
  switch (kind) {
    case 'first-start': return {
      title: '欢迎使用 AhaStudio', message: '欢迎使用 AhaStudio',
      detail: '当前数据目录下没有找到工作区数据。第一次使用请选择「新建工作区」，它只用来保存设置、对话和任务等数据；'
        + '新建时不会在磁盘上创建代码项目或 Git 仓库，也不会改动你的任何文件。\n\n'
        + '如果你之前用过 AhaStudio，但当前找不到原来的数据，请选择从备份恢复；AhaStudio 无法自动区分这两种情况。' + BACKUP_SCOPE_NOTE,
    };
    case 'newer': return {
      title: 'AhaStudio', message: '工作区由更高版本的 AhaStudio 创建',
      detail: '此版本只识别它，不修改任何文件：不升级、不修复、不启动 Agent、不整理记忆、不清理文件。请使用新版本打开；'
        + '也可以导出诊断信息与数据库副本。',
    };
    case 'missing': return { title: 'AhaStudio', message: '工作区缺少数据库文件',
      detail: `app-state.db 或 runtime.db 不在原位。${KEEP}可以从已有备份恢复，或把移走的文件放回后重试。${BACKUP_SCOPE_NOTE}` };
    case 'corrupt': return { title: 'AhaStudio', message: '工作区数据库已损坏',
      detail: `完整性检查未通过。${KEEP}原数据库、WAL 与诊断信息都会保留。可以从已有备份恢复，或导出诊断信息。${BACKUP_SCOPE_NOTE}` };
    case 'invalid': return { title: 'AhaStudio', message: '无法识别工作区目录',
      detail: `profile.json 缺失或无效，或目录中有无法识别的内容。${KEEP}可以从已有备份恢复，或导出诊断信息。${BACKUP_SCOPE_NOTE}` };
    case 'incompatible': return { title: 'AhaStudio', message: '工作区格式不受支持',
      detail: `数据库版本或布局不受此版本支持（可能来自预览版本）。${KEEP}可以从已有备份恢复，或导出诊断信息。${BACKUP_SCOPE_NOTE}` };
    case 'upgrade-failed': return { title: 'AhaStudio', message: '工作区升级没有完成',
      detail: '升级前已自动备份两个数据库；已完成的升级步骤已保存，服务尚未启动。可以重试升级（从已完成的版本继续），'
        + '或把两个数据库整组回滚到升级前的备份（升级留下的数据库会移到 upgrade/failed-* 保留）。' };
    case 'busy': return { title: 'AhaStudio', message: '工作区正被占用',
      detail: '另一个 AhaStudio 进程可能仍在运行或正在退出。请等它退出后重试。' };
    case 'permission': return { title: 'AhaStudio', message: '没有访问工作区的权限',
      detail: `请检查数据目录的权限后重试。${KEEP}` };
    case 'disk-full': return { title: 'AhaStudio', message: '磁盘空间不足',
      detail: `请释放磁盘空间后重试。${KEEP}` };
    case 'io': return { title: 'AhaStudio', message: '读写工作区时出错',
      detail: `可能是磁盘或网络盘故障。${KEEP}请检查后重试，或导出诊断信息。` };
    case 'initialization': return { title: 'AhaStudio', message: '工作区数据加载失败',
      detail: '数据库已打开，但工作区初始化没有完成。可以重启重试、从备份恢复，或导出诊断与数据库副本。' + BACKUP_SCOPE_NOTE };
    case 'restore': return { title: 'AhaStudio', message: '无法完成上次确认的恢复',
      detail: `待恢复的标记或准备好的副本无效。原工作区目录保持不变。可以重新选择备份，或导出诊断信息。` };
    default: return { title: 'AhaStudio', message: '无法打开工作区',
      detail: `${KEEP}可以重试、从已有备份恢复，或导出诊断信息。` };
  }
}

export interface StartupError { code?: string; message: string }

export type StartupResult<P> =
  | {
    kind: 'opened'; profile: P; restored: Awaited<ReturnType<typeof applyPendingRestore>>;
    /** This call created the Profile: the person chose a new workspace and the directory was empty. */
    created: boolean;
  }
  | { kind: 'first-start'; diagnostics: ProfileDiagnostics }
  | { kind: 'newer'; diagnostics: ProfileDiagnostics }
  | { kind: 'failed'; problem: StartupProblem; error: StartupError; diagnostics: ProfileDiagnostics };

export function startupError(error: unknown): StartupError {
  const code = (error as { code?: unknown })?.code;
  return { ...(typeof code === 'string' ? { code } : {}), message: error instanceof Error ? error.message : String(error) };
}

/**
 * Applies a confirmed restore, then opens the Profile. An empty Profile is created only with
 * `create` (the person chose a new workspace); a newer Profile is closed again without any change.
 * No service may start before this returns `opened`.
 */
export async function startProfile<P extends { readOnly: boolean; close(): Promise<void> }>(input: {
  profilesRoot: string; profileRoot: string; backupsRoot?: string; open: (directory: string) => Promise<P>; create?: boolean;
}): Promise<StartupResult<P>> {
  const backupsRoot = input.backupsRoot ?? join(input.profileRoot, 'backups');
  let restored: Awaited<ReturnType<typeof applyPendingRestore>>;
  try {
    restored = await applyPendingRestore(input.profilesRoot, basename(input.profileRoot));
  } catch (error) {
    return { kind: 'failed', problem: 'restore', error: startupError(error), diagnostics: await diagnoseProfile(input.profileRoot, backupsRoot) };
  }
  const before = await diagnoseProfile(input.profileRoot, backupsRoot);
  if (before.empty && !input.create) return { kind: 'first-start', diagnostics: before };
  let profile: P;
  try {
    profile = await input.open(input.profileRoot);
  } catch (error) {
    const diagnostics = await diagnoseProfile(input.profileRoot, backupsRoot);
    return { kind: 'failed', problem: classifyStartupError(error, diagnostics), error: startupError(error), diagnostics };
  }
  if (profile.readOnly) {
    await profile.close();
    return { kind: 'newer', diagnostics: await diagnoseProfile(input.profileRoot, backupsRoot) };
  }
  return { kind: 'opened', profile, restored, created: Boolean(input.create) && before.empty && !restored.applied };
}

/**
 * Restores a backup generation while the Profile is closed (startup recovery): validates it in an
 * isolated directory, then switches it in by renames, keeping the current directory as
 * `<name>.before-restore-*`.
 */
export async function restoreAtStartup(input: {
  generationDir: string; profilesRoot: string; profileRoot: string; openProfile: OpenForRestore; allowIncomplete?: boolean;
}): Promise<{ manifest: BackupManifest; preservedAs: string | null }> {
  // The Profile is closed here, so a pending restore that can never be applied may be dropped explicitly.
  const prepared = await prepareRestore({
    generationDir: input.generationDir, profilesRoot: input.profilesRoot, openProfile: input.openProfile, allowIncomplete: input.allowIncomplete,
    discardStale: true,
  });
  requestRestore(input.profilesRoot, prepared);
  const applied = await applyPendingRestore(input.profilesRoot, basename(input.profileRoot));
  return { manifest: prepared.manifest, preservedAs: applied.preservedAs };
}

/**
 * Rolls an unfinished upgrade back as a group while the Profile is closed. Afterwards the app must
 * quit: starting again in this (newer) build would rerun the same failed upgrade on the restored group.
 */
export async function rollbackUpgradeAtStartup<R>(profileRoot: string, rollback: (directory: string) => Promise<R>): Promise<{ next: 'quit'; result: R; notice: ProblemText }> {
  const result = await rollback(profileRoot);
  return {
    next: 'quit', result,
    notice: { title: 'AhaStudio', message: '已把两个数据库整组回滚到升级前',
      detail: '升级失败留下的数据库保留在 upgrade/failed-*，没有删除。AhaStudio 现在会退出；请用升级前的旧版本打开工作区，'
        + '直接用此版本再次启动会重新执行同一升级。' },
  };
}

/**
 * Writes `diagnostics.json` and copies of the Profile's manifest and databases (with sidecars) into a
 * new folder under `destination`. The Profile itself is only read.
 */
export async function exportDiagnostics(input: {
  diagnostics: ProfileDiagnostics; error?: StartupError; destination: string; versions?: Record<string, string | undefined>;
  /** Also copies the redacted runtime logs and crash breadcrumbs into `logs/`. */
  runtimeLogs?: { logsDir: string; secrets?: readonly string[] };
}): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dir = join(input.destination, `aha-profile-diagnostics-${stamp}`);
  await mkdir(dir, { mode: 0o700 });
  const copied: string[] = [];
  const names = ['profile.json', ...kinds.flatMap(kind => ['', '-wal', '-shm', '-journal'].map(suffix => `${kind}.db${suffix}`))];
  for (const name of names) {
    const source = join(input.diagnostics.profileRoot, name);
    if (!(await lstat(source).catch(() => null))?.isFile()) continue;
    await copyFile(source, join(dir, name), constants.COPYFILE_EXCL);
    copied.push(name);
  }
  let runtimeLogs: Awaited<ReturnType<typeof copyRedactedLogs>> | { error: string } | null = null;
  if (input.runtimeLogs) {
    try {
      runtimeLogs = await copyRedactedLogs(input.runtimeLogs.logsDir, join(dir, 'logs'), input.runtimeLogs.secrets ?? []);
    } catch (error) {
      runtimeLogs = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  await writeFile(join(dir, 'diagnostics.json'), JSON.stringify({
    diagnostics: input.diagnostics, error: input.error ?? null, versions: input.versions ?? {}, copied, note: BACKUP_SCOPE_NOTE,
    ...(runtimeLogs ? { runtimeLogs } : {}),
  }, null, 2), { mode: 0o600, flag: 'wx' });
  return dir;
}
