import { app, safeStorage } from 'electron';
import type { AppState } from './persistence/sqlite/client.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from './persistence/durable-file-write.js';
import { migrateSettings, type LegacySettings } from './settings-migration.js';
import {
  normalizeOrchestrationSettings,
  type OrchestrationSettings,
} from './orchestration/orchestration-settings.js';

import {
  normalizeAgentPermissionsSettings,
  type AgentPermissionsSettings,
} from './orchestration/agent-permissions.js';

export {
  normalizeOrchestrationSettings,
  normalizeAgentPermissionsSettings,
  type OrchestrationSettings,
  type AgentPermissionsSettings,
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
  /** Agent permissions for terminals and new conversations (5-choice model); absent means Ask. */
  agentPermissions?: AgentPermissionsSettings;
}

let cachedSettings: Settings | null = null;
let database: AppState | undefined;
let onSecrets: ((values: string[]) => void) | undefined;
export function searchSecrets() {
  const settings = getSettings();
  return [settings.voicePolishApiKey, settings.xfyunAsr?.apiKey, settings.xfyunAsr?.apiSecret]
    .filter((s): s is string => !!s);
}
export function observeSearchSecrets(listener?: (values: string[]) => void) { onSecrets = listener; }
let revision = 0;
let pending = Promise.resolve();

export async function installSettings(db: AppState): Promise<boolean> {
  const stored = await db.readSettings();
  const settings: Settings = { ...stored.document, ...stored.secrets, schemaVersion: 2 };
  if (settings.orchestration) settings.orchestration = normalizeOrchestrationSettings(settings.orchestration);
  if (settings.agentPermissions) settings.agentPermissions = normalizeAgentPermissionsSettings(settings.agentPermissions);
  let available = true;
  try { cachedSettings = decodeLoadedSettings(settings); }
  catch {
    // Preserve ciphertext when the OS key cannot be unlocked; never replace it with plaintext.
    cachedSettings = settings;
    available = false;
  }
  revision = stored.revision;
  database = db;
  return available;
}

export function settingsSettled() { return pending; }

function settingsFilePath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

function requireEncryption() {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')) {
    throw new Error('Settings encryption is unavailable');
  }
}

function decryptString(b64: string): string {
  requireEncryption();
  try {
    return safeStorage.decryptString(Buffer.from(b64, 'base64'));
  } catch {
    throw new Error('Failed to decrypt settings');
  }
}

function encryptString(plain: string): string {
  requireEncryption();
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
  // patchedSettings invalidates ciphertext only for credentials the caller changed.
  if (!disk.voicePolishApiKeyEncrypted && disk.voicePolishApiKey) {
    disk.voicePolishApiKeyEncrypted = encryptString(disk.voicePolishApiKey);
  }
  delete disk.voicePolishApiKey;
  const xfyun = disk.xfyunAsr;
  if (!disk.xfyunAsrEncrypted && xfyun && (xfyun.appId || xfyun.apiKey || xfyun.apiSecret)) {
    disk.xfyunAsrEncrypted = encryptString(JSON.stringify(xfyun));
  }
  delete disk.xfyunAsr;
  return disk;
}

function writeSettingsFile(file: string, settings: LegacySettings): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileDurableSync(durableWriteTempPath(file), file, JSON.stringify(settings, null, 2), 0o600);
}

function protectLegacyBackup(file: string, original?: LegacySettings): void {
  const backup = `${file}.v1.bak`;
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
  const loadedPermissions = (migration.settings as Settings).agentPermissions;
  if (loadedPermissions !== undefined) {
    (migration.settings as Settings).agentPermissions = normalizeAgentPermissionsSettings(loadedPermissions);
  }
  protectLegacyBackup(file, migration.changed ? raw : undefined);
  if (migration.changed) {
    writeSettingsFile(file, encodeSettingsForDisk(migration.settings));
  }
  cachedSettings = decodeLoadedSettings(migration.settings);
  return cachedSettings;
}

function patchedSettings(patch: Partial<Settings>): Settings {
  const current = getSettings();
  const next: Settings = { ...current, ...patch, schemaVersion: 2 };
  for (const key of Object.keys(patch) as (keyof Settings)[]) {
    if (patch[key] === undefined) delete next[key];
  }
  // Explicit clears must also work when decryption failed and no plaintext is cached.
  if (Object.hasOwn(patch, 'voicePolishApiKey') && (!next.voicePolishApiKey || next.voicePolishApiKey !== current.voicePolishApiKey)) {
    delete next.voicePolishApiKeyEncrypted;
  }
  if (Object.hasOwn(patch, 'xfyunAsr')) {
    const fields = ['appId', 'apiKey', 'apiSecret'] as const;
    if (!next.xfyunAsr || !current.xfyunAsr || fields.some(k => next.xfyunAsr?.[k] !== current.xfyunAsr?.[k])) {
      delete next.xfyunAsrEncrypted;
    }
  }
  return next;
}

export function updateSettings(update: Partial<Settings> | ((current: Settings) => Partial<Settings>)) {
  const nextSettings = () => patchedSettings(typeof update === 'function' ? update(getSettings()) : update);
  const db = database;
  if (!db) {
    const next = nextSettings();
    writeSettingsFile(settingsFilePath(), encodeSettingsForDisk(next));
    cachedSettings = next;
    return next;
  }
  const run = pending.then(async () => {
    const next = nextSettings();
    const { voicePolishApiKeyEncrypted, xfyunAsrEncrypted, ...document } = encodeSettingsForDisk(next);
    const secrets: Record<string, string> = {};
    if (voicePolishApiKeyEncrypted) secrets.voicePolishApiKeyEncrypted = voicePolishApiKeyEncrypted;
    if (xfyunAsrEncrypted) secrets.xfyunAsrEncrypted = xfyunAsrEncrypted;
    revision = await db.saveSettings({ revision, document, secrets });
    const previous = searchSecrets();
    cachedSettings = { ...next, ...secrets };
    const current = searchSecrets();
    if (JSON.stringify(previous) !== JSON.stringify(current)) onSecrets?.(current);
    return cachedSettings;
  });
  pending = run.then(() => undefined, () => undefined);
  return run;
}

/** The stored agent permissions, normalized (defaults when never set). */
export function getAgentPermissions(): AgentPermissionsSettings {
  return normalizeAgentPermissionsSettings(getSettings().agentPermissions);
}

export function clearVoicePrint() {
  return updateSettings({ voicePrint: undefined, voiceLockEnabled: false });
}
