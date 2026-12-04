import { app, safeStorage } from 'electron';
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from './persistence/durable-file-write.js';
import { migrateSettings, type LegacySettings } from './settings-migration.js';
import {
  DEFAULT_ORCHESTRATION_SETTINGS,
  normalizeOrchestrationSettings,
  ORCHESTRATION_CONFIRM_MODES,
  ORCHESTRATION_PEER_MESSAGING_MODES,
  ORCHESTRATION_TASK_KINDS,
  reviewPolicyFields,
  type OrchestrationAgentProfile,
  type OrchestrationConfirmMode,
  type OrchestrationPeerMessagingMode,
  type OrchestrationSettings,
  type OrchestrationTaskKind,
} from './orchestration/orchestration-settings.js';

export {
  DEFAULT_ORCHESTRATION_SETTINGS,
  normalizeOrchestrationSettings,
  ORCHESTRATION_CONFIRM_MODES,
  ORCHESTRATION_PEER_MESSAGING_MODES,
  ORCHESTRATION_TASK_KINDS,
  reviewPolicyFields,
  type OrchestrationAgentProfile,
  type OrchestrationConfirmMode,
  type OrchestrationPeerMessagingMode,
  type OrchestrationSettings,
  type OrchestrationTaskKind,
};

export interface VoicePrint {
  embedding: number[];
  model: string;
  secondsCaptured: number;
  enrolledAt: number;
}

export interface XfyunAsrCredentials {
  appId?: string;
  apiKey?: string;
  apiSecret?: string;
}

export interface Settings {
  schemaVersion?: 2;
  voiceLockEnabled?: boolean;
  voicePrint?: VoicePrint;
  voicePolishEnabled?: boolean;
  voicePolishApiKey?: string;
  voicePolishApiKeyEncrypted?: string;
  voicePolishBaseUrl?: string;
  voicePolishModel?: string;
  handheldMode?: 'auto' | 'desktop' | 'handheld';
  xfyunAsr?: XfyunAsrCredentials;
  xfyunAsrEncrypted?: string;
  orchestration?: OrchestrationSettings;
}

let cachedSettings: Settings | null = null;

function settingsFilePath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

function decryptString(b64: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Settings encryption is unavailable');
  try {
    return safeStorage.decryptString(Buffer.from(b64, 'base64'));
  } catch {
    throw new Error('Failed to decrypt settings');
  }
}

function encryptString(plain: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Settings encryption is unavailable');
  try {
    return safeStorage.encryptString(plain).toString('base64');
  } catch {
    throw new Error('Failed to encrypt settings');
  }
}

function decodeLoadedSettings(raw: Settings): Settings {
  const out: Settings = { ...raw };
  if (raw.voicePolishApiKeyEncrypted) {
    out.voicePolishApiKey = decryptString(raw.voicePolishApiKeyEncrypted);
  }
  if (raw.xfyunAsrEncrypted) {
    out.xfyunAsr = JSON.parse(decryptString(raw.xfyunAsrEncrypted)) as XfyunAsrCredentials;
  }
  return out;
}

function encodeSettingsForDisk(settings: LegacySettings): LegacySettings {
  const disk = { ...settings };
  if (disk.anthropicApiKey) {
    disk.anthropicApiKeyEncrypted = encryptString(disk.anthropicApiKey);
    delete disk.anthropicApiKey;
  }
  if (disk.voicePolishApiKey) {
    disk.voicePolishApiKeyEncrypted = encryptString(disk.voicePolishApiKey);
    delete disk.voicePolishApiKey;
  } else if (!disk.voicePolishApiKeyEncrypted) {
    delete disk.voicePolishApiKey;
  }
  const xfyun = disk.xfyunAsr;
  if (xfyun && (xfyun.appId || xfyun.apiKey || xfyun.apiSecret)) {
    disk.xfyunAsrEncrypted = encryptString(JSON.stringify(xfyun));
    delete disk.xfyunAsr;
  } else if (!disk.xfyunAsrEncrypted) {
    delete disk.xfyunAsr;
  }
  return disk;
}

function writeSettingsFile(file: string, settings: LegacySettings): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileDurableSync(durableWriteTempPath(file), file, JSON.stringify(settings, null, 2), 0o600);
}

function protectLegacyBackup(file: string, original?: LegacySettings): void {
  const backup = file + '.v1.bak';
  const existing = existsSync(backup);
  let legacy: LegacySettings | undefined = original;
  if (existing) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(backup, 'utf8'));
      legacy = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as LegacySettings
        : undefined;
    } catch (error) {
      console.warn('[settings] failed to read legacy backup; leaving it untouched:', error);
      return;
    }
  }
  if (!legacy || (existing && !legacy.anthropicApiKey && !legacy.voicePolishApiKey && !legacy.xfyunAsr)) return;
  try {
    writeSettingsFile(backup, encodeSettingsForDisk(legacy));
  } catch (error) {
    if (!existing) throw error;
    console.warn('[settings] could not protect existing legacy backup:', error);
  }
}

export function getSettings(): Settings {
  if (cachedSettings) return cachedSettings;
  const file = settingsFilePath();
  if (!existsSync(file)) {
    protectLegacyBackup(file);
    cachedSettings = { schemaVersion: 2 };
    return cachedSettings;
  }

  const raw = JSON.parse(readFileSync(file, 'utf8')) as LegacySettings;
  const migration = migrateSettings(raw ?? {});
  if (migration.settings.orchestration !== undefined) {
    migration.settings.orchestration = normalizeOrchestrationSettings(migration.settings.orchestration);
  }
  protectLegacyBackup(file, migration.changed ? raw : undefined);
  if (migration.changed) {
    writeSettingsFile(file, encodeSettingsForDisk(migration.settings));
  }
  cachedSettings = decodeLoadedSettings(migration.settings);
  return cachedSettings;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next: Settings = { ...getSettings(), ...patch, schemaVersion: 2 };
  for (const key of Object.keys(patch) as (keyof Settings)[]) {
    if (patch[key] === undefined) delete next[key];
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'voicePolishApiKey')) {
    delete next.voicePolishApiKeyEncrypted;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'xfyunAsr')) {
    delete next.xfyunAsrEncrypted;
  }
  writeSettingsFile(settingsFilePath(), encodeSettingsForDisk(next));
  cachedSettings = next;
  return cachedSettings;
}

export function clearVoicePrint(): Settings {
  return updateSettings({ voicePrint: undefined, voiceLockEnabled: false });
}
