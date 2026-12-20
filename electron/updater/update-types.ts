export type UpdateChannel = 'stable' | 'beta';

export interface AppUpdateSettings {
  channel: UpdateChannel;
  autoCheck: boolean;
  autoDownload: boolean;
}

export interface AppUpdateSettingsPatch {
  channel?: UpdateChannel;
  autoCheck?: boolean;
  autoDownload?: boolean;
}

export type UpdateStatus =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'waiting-for-idle'
  | 'installing'
  | 'error';

export type UpdateErrorPhase = 'check' | 'download' | 'verify' | 'backup' | 'install';

export interface UpdateReleaseInfo {
  version: string;
  channel: UpdateChannel;
  isPrerelease: boolean;
  releaseName: string | null;
  releaseDate: string | null;
  releaseNotes: string | null;
  sha512: string | null;
  sizeBytes: number | null;
  sourceUrl: string | null;
  verified: boolean;
  signatureStatus: 'verified' | 'unsigned-local' | 'unverified';
}

export interface UpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface BusyWorkItem {
  kind: 'agent-session' | 'workstream-agent' | 'swarm-member' | 'terminal' | 'workstream-task' | 'background-job';
  id: string;
  label: string;
  detail?: string;
}

export interface BusyWorkSummary {
  unavailable?: boolean;
  busy: boolean;
  agents: number;
  terminals: number;
  tasks: number;
  backgroundJobs: number;
  items: BusyWorkItem[];
}

export interface UpdateBackupInfo {
  id: string;
  createdAt: number;
  complete: boolean;
}

export interface UpdateErrorInfo {
  phase: UpdateErrorPhase;
  message: string;
  retryable: boolean;
  at: number;
}

export interface UpdateRecoveryNotice {
  kind: 'install-failed-reverted' | 'upgraded';
  fromVersion: string;
  toVersion: string;
  channel: UpdateChannel;
  backupId: string | null;
  backupCreatedAt: number | null;
  at: number;
  message: string;
  detail: string;
}

export interface AppUpdateSnapshot {
  supported: boolean;
  unsupportedReason: string | null;
  currentVersion: string;
  currentChannel: UpdateChannel;
  settings: AppUpdateSettings;
  status: UpdateStatus;
  availableUpdate: UpdateReleaseInfo | null;
  progress: UpdateProgress | null;
  busyWork: BusyWorkSummary;
  deferredInstall: boolean;
  lastCheckedAt: number | null;
  lastError: UpdateErrorInfo | null;
  preUpdateBackup: UpdateBackupInfo | null;
  recoveryNotice: UpdateRecoveryNotice | null;
  feedSourceLabel: string;
}

export interface UpdateAttemptRecord {
  attemptId: string;
  status: 'installing' | 'succeeded' | 'failed';
  fromVersion: string;
  toVersion: string;
  channel: UpdateChannel;
  backupId: string | null;
  backupCreatedAt: number | null;
  installerSha512: string | null;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  acknowledged?: boolean;
}

export const EMPTY_BUSY_WORK: BusyWorkSummary = {
  busy: false,
  agents: 0,
  terminals: 0,
  tasks: 0,
  backgroundJobs: 0,
  items: [],
};

export function isPrereleaseVersionString(version: string): boolean {
  const withoutBuild = String(version ?? '').trim().split('+')[0] ?? '';
  return withoutBuild.includes('-');
}

export function defaultChannelForVersion(version: string): UpdateChannel {
  return isPrereleaseVersionString(version) ? 'beta' : 'stable';
}

export function defaultAppUpdateSettings(currentVersion: string): AppUpdateSettings {
  return {
    channel: defaultChannelForVersion(currentVersion),
    autoCheck: true,
    autoDownload: false,
  };
}

export function normalizeAppUpdateSettings(
  raw: unknown,
  currentVersion: string,
): AppUpdateSettings {
  const defaults = defaultAppUpdateSettings(currentVersion);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const obj = raw as Record<string, unknown>;
  const channel: UpdateChannel = obj.channel === 'stable' || obj.channel === 'beta'
    ? obj.channel
    : defaults.channel;
  const autoCheck = typeof obj.autoCheck === 'boolean' ? obj.autoCheck : defaults.autoCheck;
  const autoDownload = typeof obj.autoDownload === 'boolean' ? obj.autoDownload : defaults.autoDownload;
  return { channel, autoCheck, autoDownload };
}

const UPDATE_SETTINGS_KEYS = new Set(['channel', 'autoCheck', 'autoDownload']);

export function parseAppUpdateSettingsPatch(
  patch: unknown,
  current: AppUpdateSettings,
): { ok: true; settings: AppUpdateSettings } | { ok: false; error: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '更新设置参数必须是对象' };
  }
  const obj = patch as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!UPDATE_SETTINGS_KEYS.has(key)) {
      return { ok: false, error: `未知的更新设置字段：${key}` };
    }
  }
  const next: AppUpdateSettings = { ...current };
  if (Object.prototype.hasOwnProperty.call(obj, 'channel')) {
    if (obj.channel !== 'stable' && obj.channel !== 'beta') {
      return { ok: false, error: '更新渠道必须是 stable 或 beta' };
    }
    next.channel = obj.channel;
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'autoCheck')) {
    if (typeof obj.autoCheck !== 'boolean') {
      return { ok: false, error: 'autoCheck 必须是布尔值' };
    }
    next.autoCheck = obj.autoCheck;
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'autoDownload')) {
    if (typeof obj.autoDownload !== 'boolean') {
      return { ok: false, error: 'autoDownload 必须是布尔值' };
    }
    next.autoDownload = obj.autoDownload;
  }
  return { ok: true, settings: next };
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Converts electron-updater `releaseNotes` (string, HTML fragment from GitHub Atom,
 * or array of `{ version, note }`) into clean plain text/markdown safe for rendering.
 */
export function formatReleaseNotes(
  raw: string | Array<{ version?: string; note?: string | null }> | null | undefined,
): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const cleaned = stripHtmlTags(raw);
    return cleaned || null;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const note = typeof entry.note === 'string' ? stripHtmlTags(entry.note) : '';
      if (!note) continue;
      parts.push(entry.version ? `### v${entry.version.replace(/^v/i, '')}\n${note}` : note);
    }
    return parts.length > 0 ? parts.join('\n\n') : null;
  }
  return null;
}
