import { dialog } from 'electron';
import { rm } from 'node:fs/promises';
import { BackupError, listBackups, prepareRestore, requestRestore, verifyBackup, type BackupManifest, type OpenForRestore } from './persistence/profile-backup.js';
import { BACKUP_SCOPE_NOTE } from './persistence/profile-startup.js';

type Ask = (options: { message: string; detail: string; buttons: string[]; confirm: true }) => Promise<string>;

export async function pickBackupFolder() {
  const picked = await dialog.showOpenDialog({ title: '选择备份文件夹（包含 manifest.json）', properties: ['openDirectory'] });
  return picked.canceled ? undefined : picked.filePaths[0];
}

export async function confirmRestore(manifest: BackupManifest, ask: Ask, restart: boolean) {
  const action = restart ? '恢复并重启' : '恢复';
  const choice = await ask({
    message: `恢复到 ${new Date(manifest.createdAt).toLocaleString()} 的备份？`,
    detail: (restart ? '准备完成后将自动重启。' : '') + '备份之后的改动不会出现在恢复后的工作区。'
      + '当前工作区目录会保留为 default.before-restore-*，不会删除。\n' + BACKUP_SCOPE_NOTE
      + '\n恢复后不会自动重发未确认的外部调用，旧的一次性授权和整合进度需要重新确认。'
      + (manifest.complete ? '' : '\n此备份不完整，下一步请核对缺失项。'),
    buttons: [action, '取消'], confirm: true,
  });
  if (choice !== action) return false;
  if (manifest.complete) return true;
  return await ask({
    message: '备份不完整，仍然恢复？',
    detail: '以下内容可能缺失或不一致：\n' + manifest.missing.map(item => item.path).join('\n')
      + (restart ? '\n确认后将自动重启。' : ''),
    buttons: ['仍然恢复', '取消'], confirm: true,
  }) === '仍然恢复';
}

export function restoreError(error: unknown) {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'INCOMPLETE_BACKUP': return '备份不存在或不完整，请重新选择。';
    case 'BUSY': return '正在备份或恢复，请稍后重试。';
    case 'RESTORE_CONFLICT': return '已有待恢复任务，请重启应用后再试。';
    case 'DISK_FULL': case 'ENOSPC': return '磁盘空间不足，请释放空间后重试。';
    case 'PERMISSION': case 'EACCES': case 'EPERM': return '无法读写备份或工作区，请检查目录权限后重试。';
    case 'INCOMPATIBLE': return '备份版本不兼容，请使用匹配的 AhaStudio 版本恢复。';
    default: return '备份校验或准备失败，请选择包含 manifest.json 且内容未被改动的兼容备份文件夹。';
  }
}

/** A running app can only arm a switch. The normal quit fence drains writers and closes the Profile. */
export function createRestoreHandler(deps: {
  profilesRoot: string; backupsRoot: string; openProfile: OpenForRestore; ask: Ask;
  pick: typeof pickBackupFolder; stopping: () => boolean; restart: () => void;
}) {
  let busy = false;
  return async (id?: string) => {
    if (busy) throw new Error('正在选择或准备备份，请稍后重试。');
    busy = true;
    let armed = false;
    try {
      const generationDir = id === undefined ? await deps.pick()
        : (await listBackups(deps.backupsRoot)).find(item => item.id === id && item.manifest.complete)?.dir;
      if (!generationDir) {
        if (id !== undefined) throw new BackupError('INCOMPLETE_BACKUP', 'No complete generation found');
        return { scheduled: false };
      }
      const confirmed = await verifyBackup(generationDir);
      if (id !== undefined && (id !== confirmed.id || !confirmed.complete)) throw new BackupError('INVALID_BACKUP', 'Backup changed');
      if (deps.stopping() || !await confirmRestore(confirmed, deps.ask, true) || deps.stopping()) return { scheduled: false };
      const prepared = await prepareRestore({ generationDir, profilesRoot: deps.profilesRoot, openProfile: deps.openProfile,
        confirmed, allowIncomplete: !confirmed.complete });
      if (deps.stopping()) {
        // Each attempt owns a fresh directory. Only discard it before publication.
        await rm(prepared.target, { recursive: true, force: true, maxRetries: 5 });
        return { scheduled: false };
      }
      requestRestore(deps.profilesRoot, prepared);
      armed = true;
      deps.restart();
      return { scheduled: true };
    } catch (error) {
      throw new Error(armed ? '备份已准备好，但自动重启失败。请退出应用并重新打开以完成恢复。' : restoreError(error));
    } finally { busy = false; }
  };
}
