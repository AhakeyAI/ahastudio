import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileDurableSync } from '../persistence/durable-file-write.js';
import type { UpdateAttemptRecord, UpdateRecoveryNotice } from './update-types.js';

export function readUpdateAttempt(statePath: string): UpdateAttemptRecord | null {
  if (!existsSync(statePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<UpdateAttemptRecord>;
    if (
      typeof raw?.attemptId !== 'string' ||
      (raw.status !== 'installing' && raw.status !== 'succeeded' && raw.status !== 'failed') ||
      typeof raw.fromVersion !== 'string' ||
      typeof raw.toVersion !== 'string' ||
      (raw.channel !== 'stable' && raw.channel !== 'beta') ||
      typeof raw.startedAt !== 'number'
    ) {
      return null;
    }
    return {
      attemptId: raw.attemptId,
      status: raw.status,
      fromVersion: raw.fromVersion,
      toVersion: raw.toVersion,
      channel: raw.channel,
      backupId: typeof raw.backupId === 'string' ? raw.backupId : null,
      backupCreatedAt: typeof raw.backupCreatedAt === 'number' ? raw.backupCreatedAt : null,
      installerSha512: typeof raw.installerSha512 === 'string' ? raw.installerSha512 : null,
      startedAt: raw.startedAt,
      ...(typeof raw.finishedAt === 'number' ? { finishedAt: raw.finishedAt } : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
      ...(typeof raw.acknowledged === 'boolean' ? { acknowledged: raw.acknowledged } : {}),
    };
  } catch {
    return null;
  }
}

export function writeUpdateAttempt(statePath: string, record: UpdateAttemptRecord): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  writeFileDurableSync(
    `${statePath}.tmp`,
    statePath,
    JSON.stringify(record, null, 2),
    0o600,
  );
}

export function acknowledgeUpdateAttempt(statePath: string): void {
  const existing = readUpdateAttempt(statePath);
  if (!existing) return;
  writeUpdateAttempt(statePath, { ...existing, acknowledged: true });
}

export function clearUpdateAttempt(statePath: string): void {
  try {
    rmSync(statePath, { force: true });
  } catch {
    // Non-fatal cleanup.
  }
}

function buildRecoveryNotice(record: UpdateAttemptRecord, currentVersion: string): UpdateRecoveryNotice | null {
  if (record.acknowledged) return null;
  const backupHint = record.backupCreatedAt
    ? `更新前已自动创建工作区备份（${new Date(record.backupCreatedAt).toLocaleString()}），可在「全局搜索 › 存储」中随时查看或恢复。`
    : '原有工作区数据保持完整。';
  if (record.status === 'succeeded') {
    return {
      kind: 'upgraded',
      fromVersion: record.fromVersion,
      toVersion: record.toVersion,
      channel: record.channel,
      backupId: record.backupId,
      backupCreatedAt: record.backupCreatedAt,
      at: record.finishedAt ?? record.startedAt,
      message: `已从 v${record.fromVersion} 更新到 v${record.toVersion}`,
      detail: backupHint,
    };
  }
  if (record.status === 'failed') {
    const reason = record.error ? `原因：${record.error}。` : '安装程序可能被取消或异常退出。';
    return {
      kind: 'install-failed-reverted',
      fromVersion: record.fromVersion,
      toVersion: record.toVersion,
      channel: record.channel,
      backupId: record.backupId,
      backupCreatedAt: record.backupCreatedAt,
      at: record.finishedAt ?? record.startedAt,
      message: `上次更新至 v${record.toVersion} 未完成，当前已安全启动原版本 v${currentVersion}`,
      detail: `${reason}${backupHint}你可以在「应用更新」设置中重新检查并重试更新。`,
    };
  }
  return null;
}

/**
 * Reconciles an in-flight `installing` attempt on the next app launch:
 * - If the launched binary matches `toVersion`, records success.
 * - If the launched binary is still `fromVersion` (or another version), records a failed/reverted
 *   update and emits a recovery notice while allowing the original version to start cleanly.
 */
export function reconcileUpdateAttemptOnStartup(
  statePath: string,
  currentVersion: string,
  now = Date.now(),
): { record: UpdateAttemptRecord | null; recoveryNotice: UpdateRecoveryNotice | null } {
  const existing = readUpdateAttempt(statePath);
  if (!existing) return { record: null, recoveryNotice: null };

  if (existing.status === 'installing') {
    const succeeded = currentVersion.replace(/^v/, '') === existing.toVersion.replace(/^v/, '');
    const updated: UpdateAttemptRecord = succeeded
      ? { ...existing, status: 'succeeded', finishedAt: now, acknowledged: false }
      : {
          ...existing,
          status: 'failed',
          finishedAt: now,
          error: existing.error ?? '安装未生效，已继续运行原版本',
          acknowledged: false,
        };
    try {
      writeUpdateAttempt(statePath, updated);
    } catch {
      // Never block startup if runtime state write fails.
    }
    return { record: updated, recoveryNotice: buildRecoveryNotice(updated, currentVersion) };
  }

  return {
    record: existing,
    recoveryNotice: buildRecoveryNotice(existing, currentVersion),
  };
}

/**
 * Read-only helper used by startup V3 Profile recovery dialogs (`recoverAtStartup`) so
 * a database upgrade or initialization failure right after an app update explicitly points
 * the user to the automatic pre-update backup generation.
 */
export function describeUpdateContextForStartupRecovery(
  statePath: string,
  currentVersion: string,
): { backupId: string | null; note: string } | null {
  const attempt = readUpdateAttempt(statePath);
  if (!attempt) return null;
  const matchesCurrent =
    attempt.toVersion.replace(/^v/, '') === currentVersion.replace(/^v/, '') ||
    attempt.fromVersion.replace(/^v/, '') === currentVersion.replace(/^v/, '');
  if (!matchesCurrent) return null;
  if (attempt.acknowledged && attempt.status !== 'installing') return null;

  const backupTime = attempt.backupCreatedAt
    ? new Date(attempt.backupCreatedAt).toLocaleString()
    : null;
  const note = attempt.backupId && backupTime
    ? `检测到近期从 v${attempt.fromVersion} 更新到 v${attempt.toVersion}；更新前已自动创建完整备份（${backupTime}），建议直接从该备份恢复或整组回滚数据库升级。`
    : `检测到近期从 v${attempt.fromVersion} 更新到 v${attempt.toVersion}，请优先使用「整组回滚到升级前」或「从备份恢复」。`;
  return { backupId: attempt.backupId, note };
}
