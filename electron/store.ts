import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AppState } from './persistence/sqlite/client.js';
import {
  normalizeOrchestrationSettings,
  type OrchestrationSettings,
} from './orchestration/orchestration-settings.js';

import {
  normalizeAgentPermissionsSettings,
  type AgentPermissionsSettings,
} from './orchestration/agent-permissions.js';
import { normalizeOnboardingRecord, type OnboardingRecord } from './onboarding.js';
import {
  normalizeAppUpdateSettings,
  type AppUpdateSettings,
} from './updater/update-types.js';
import { appVersion } from './app-identity.js';
import {
  normalizeCliEnvSettings,
  type CliEnvMap,
  type CliEnvSettings,
} from './local-tools/cli-env.js';
import type { LocalCliId } from './local-tools/catalog.js';

export {
  normalizeOrchestrationSettings,
  normalizeAgentPermissionsSettings,
  normalizeCliEnvSettings,
  normalizeAppUpdateSettings,
  type OrchestrationSettings,
  type AgentPermissionsSettings,
  type CliEnvMap,
  type CliEnvSettings,
  type AppUpdateSettings,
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
  /** First-run quick start; written only after this run created the Profile (see onboarding.ts). */
  onboarding?: OnboardingRecord;
  /** Per-CLI default environment variables injected into launched terminals and direct sessions. */
  cliEnv?: CliEnvSettings;
  /** Stable thread boundary without storing environment values or a digest in room history. */
  codexEnvRevision?: string;
  /** Application auto-update preferences (channel isolation, background check, auto download). */
  appUpdate?: AppUpdateSettings;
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
  if (settings.onboarding !== undefined) {
    const onboarding = normalizeOnboardingRecord(settings.onboarding);
    if (onboarding) settings.onboarding = onboarding;
    else delete settings.onboarding;
  }
  if (settings.cliEnv) settings.cliEnv = normalizeCliEnvSettings(settings.cliEnv);
  if (settings.appUpdate) settings.appUpdate = normalizeAppUpdateSettings(settings.appUpdate, appVersion());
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

function encodeSettingsForDisk(settings: Settings): Settings {
  const disk = { ...settings };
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

/** Defaults until the Profile's app-state.db is open; the SQLite Profile is the only settings store. */
export function getSettings(): Settings {
  cachedSettings ??= { schemaVersion: 2 };
  return cachedSettings;
}

function patchedSettings(patch: Partial<Settings>): Settings {
  const current = getSettings();
  const next: Settings = { ...current, ...patch, schemaVersion: 2 };
  for (const key of Object.keys(patch) as (keyof Settings)[]) {
    if (patch[key] === undefined) delete next[key];
  }
  if (Object.hasOwn(patch, 'cliEnv') && !isDeepStrictEqual(current.cliEnv?.codex ?? {}, next.cliEnv?.codex ?? {})) {
    next.codexEnvRevision = randomUUID();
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
  if (!db) return Promise.reject(new Error('Settings storage is not open'));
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

/** Stored per-CLI default environment variables, normalized. */
export function getCliEnvSettings(): CliEnvSettings {
  return normalizeCliEnvSettings(getSettings().cliEnv);
}

export function getCliEnv(cliId: LocalCliId): CliEnvMap {
  return getCliEnvSettings()[cliId] ?? {};
}

/** Stored application update preferences, normalized with version-appropriate defaults. */
export function getAppUpdateSettings(currentVersion = appVersion()): AppUpdateSettings {
  return normalizeAppUpdateSettings(getSettings().appUpdate, currentVersion);
}

export function clearVoicePrint() {
  return updateSettings({ voicePrint: undefined, voiceLockEnabled: false });
}
