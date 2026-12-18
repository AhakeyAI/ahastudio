import { ipcMain, webContents } from 'electron';
import { listLocalCliInventory } from '../local-cli.js';
import { parseAgentPermissionsSettings, type AgentPermissionsSettings } from '../orchestration/agent-permissions.js';
import { DEFAULT_MEMORY_TIDY_UP, type MemoryTidyUpSettings } from '../orchestration/orchestration-settings.js';
import {
  getAgentPermissions,
  getSettings,
  updateSettings,
  clearVoicePrint,
  normalizeOrchestrationSettings,
  type OrchestrationSettings,
  type Settings,
  type VoicePrint,
  type XfyunAsrCredentials,
} from '../store.js';

function broadcastVoiceConfigChanged(excludeWebContentsId?: number): void {
  for (const wc of webContents.getAllWebContents()) {
    if (wc.id === excludeWebContentsId) continue;
    wc.send('voiceconfig:changed');
  }
}

function broadcastVoiceInputChanged(): void {
  for (const wc of webContents.getAllWebContents()) {
    wc.send('settings:voice-input-changed');
  }
}

const orchestrationSettingsListeners = new Set<() => void>();

/** Main-process observers of orchestration settings changes (e.g. Workstream autonomy follows swarmAutoTeam). */
export function onOrchestrationSettingsChanged(listener: () => void): () => void {
  orchestrationSettingsListeners.add(listener);
  return () => orchestrationSettingsListeners.delete(listener);
}

function broadcastOrchestrationSettingsChanged(): void {
  for (const listener of [...orchestrationSettingsListeners]) {
    try {
      listener();
    } catch (error) {
      console.warn('[settings] orchestration listener failed:', error);
    }
  }
  for (const wc of webContents.getAllWebContents()) {
    wc.send('settings:orchestration-changed');
  }
}

const agentPermissionsListeners = new Set<(settings: AgentPermissionsSettings) => void>();

/** Main-process observers of agent permission changes. */
export function onAgentPermissionsChanged(listener: (settings: AgentPermissionsSettings) => void): () => void {
  agentPermissionsListeners.add(listener);
  return () => agentPermissionsListeners.delete(listener);
}

/**
 * Validates and stores a person's agent-permission settings. Strict: unknown keys or values are
 * refused rather than dropped, so a malformed write can never widen a stored choice.
 */
export function buildAgentPermissionsUpdate(
  value: unknown,
): { ok: true; settings: AgentPermissionsSettings } | { ok: false; error: string } {
  const parsed = parseAgentPermissionsSettings(value);
  return parsed.ok ? { ok: true, settings: parsed.value } : parsed;
}

export interface RegisterSettingsIpcOptions {
  /** Only the person's own windows (main and settings) may change agent permissions. */
  isPersonSender?: (webContentsId: number) => boolean;
}

export interface OrchestrationSettingsPatch {
  defaultCrossDevice?: boolean;
  swarmAutoTeam?: boolean;
  swarmAutoCleanup?: boolean;
  workstreamsEnabled?: boolean;
  autoMemoryEnabled?: boolean;
  memoryTidyUp?: Partial<MemoryTidyUpSettings>;
}

const ORCHESTRATION_SETTING_KEYS = new Set([
  'defaultCrossDevice',
  'swarmAutoTeam',
  'swarmAutoCleanup',
  'workstreamsEnabled',
  'autoMemoryEnabled',
  'memoryTidyUp',
]);

export function buildOrchestrationSettingsUpdate(
  patch: unknown,
  current?: Partial<OrchestrationSettings>,
): { ok: true; settings: OrchestrationSettings } | { ok: false; error: string } {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return { ok: false, error: 'orchestration settings patch must be an object' };
  }
  const patchObj = patch as Record<string, unknown>;
  for (const key of Object.keys(patchObj)) {
    if (!ORCHESTRATION_SETTING_KEYS.has(key)) {
      return { ok: false, error: `unknown orchestration setting: ${key}` };
    }
  }

  const next = normalizeOrchestrationSettings(current);
  if (Object.hasOwn(patchObj, 'defaultCrossDevice')) {
    if (typeof patchObj.defaultCrossDevice !== 'boolean') return { ok: false, error: 'defaultCrossDevice must be a boolean' };
    if (patchObj.defaultCrossDevice) next.defaultCrossDevice = true;
    else delete next.defaultCrossDevice;
  }

  for (const key of ['swarmAutoTeam', 'swarmAutoCleanup', 'workstreamsEnabled', 'autoMemoryEnabled'] as const) {
    if (!Object.prototype.hasOwnProperty.call(patchObj, key)) continue;
    if (typeof patchObj[key] !== 'boolean') return { ok: false, error: `${key} must be a boolean` };
    // swarmAutoTeam defaults off, so turning it on is what gets stored; the others default on.
    if (key === 'swarmAutoTeam') next.swarmAutoTeam = patchObj[key] as boolean;
    else if (patchObj[key]) delete next[key];
    else next[key] = false;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, 'memoryTidyUp')) {
    const value = patchObj.memoryTidyUp;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'memoryTidyUp must be an object' };
    const fields = value as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      if (!['on', 'every', 'at', 'cli'].includes(key)) return { ok: false, error: `unknown memoryTidyUp field: ${key}` };
    }
    if (fields.on !== undefined && typeof fields.on !== 'boolean') return { ok: false, error: 'memoryTidyUp.on must be a boolean' };
    if (fields.every !== undefined && fields.every !== 'night' && fields.every !== 'week') return { ok: false, error: 'memoryTidyUp.every is invalid' };
    if (fields.at !== undefined && (typeof fields.at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(fields.at))) return { ok: false, error: 'memoryTidyUp.at is invalid' };
    if (fields.cli !== undefined && fields.cli !== 'codex' && fields.cli !== 'claude') return { ok: false, error: 'memoryTidyUp.cli is invalid' };
    next.memoryTidyUp = { ...(next.memoryTidyUp ?? DEFAULT_MEMORY_TIDY_UP), ...fields } as MemoryTidyUpSettings;
  }

  return { ok: true, settings: normalizeOrchestrationSettings(next) };
}

export interface VoicePrefPatch {
  voicePolishEnabled?: boolean;
  voicePolishApiKey?: string;
  voicePolishBaseUrl?: string;
  voicePolishModel?: string;
  xfyunAsr?: XfyunAsrCredentials;
}

const VOICE_PREF_KEYS = new Set([
  'voicePolishEnabled',
  'voicePolishApiKey',
  'voicePolishBaseUrl',
  'voicePolishModel',
  'xfyunAsr',
]);

export function buildVoicePrefUpdate(
  patch: VoicePrefPatch,
): { ok: true; next: Partial<Settings> } | { ok: false; error: string } {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return { ok: false, error: 'voice input patch must be an object' };
  }
  for (const key of Object.keys(patch)) {
    if (!VOICE_PREF_KEYS.has(key)) return { ok: false, error: `unknown voice input field: ${key}` };
  }

  const next: Partial<Settings> = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'voicePolishEnabled')) {
    if (typeof patch.voicePolishEnabled !== 'boolean') {
      return { ok: false, error: 'voicePolishEnabled must be a boolean' };
    }
    next.voicePolishEnabled = patch.voicePolishEnabled;
  }

  for (const key of ['voicePolishApiKey', 'voicePolishBaseUrl', 'voicePolishModel'] as const) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = patch[key];
    if (typeof value !== 'string') return { ok: false, error: `${key} must be a string` };
    next[key] = value.trim() || undefined;
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'xfyunAsr')) {
    const credentials = patch.xfyunAsr;
    if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials)) {
      return { ok: false, error: 'xfyunAsr must be an object' };
    }
    for (const key of Object.keys(credentials)) {
      if (!['appId', 'apiKey', 'apiSecret'].includes(key)) {
        return { ok: false, error: `unknown xfyunAsr field: ${key}` };
      }
    }
    const cleaned: XfyunAsrCredentials = {};
    for (const key of ['appId', 'apiKey', 'apiSecret'] as const) {
      const value = credentials[key];
      if (value !== undefined && typeof value !== 'string') {
        return { ok: false, error: `xfyunAsr.${key} must be a string` };
      }
      if (typeof value === 'string') cleaned[key] = value.trim();
    }
    next.xfyunAsr = cleaned;
  }
  return { ok: true, next };
}

export function registerSettingsIpc(options: RegisterSettingsIpcOptions = {}): void {
  // No callback means no window has been authorized; permission reads and writes both deny.
  const isPerson = (id: number) => options.isPersonSender?.(id) ?? false;
  ipcMain.handle('settings:get-agent-permissions', async (event) => {
    if (!isPerson(event.sender.id)) return { ok: false, error: 'Sender is not an authorized application window' };
    return { ok: true, settings: getAgentPermissions() };
  });

  ipcMain.handle('settings:set-agent-permissions', async (event, value: unknown) => {
    if (!isPerson(event.sender.id)) return { ok: false, error: 'Sender is not an authorized application window' };
    const result = buildAgentPermissionsUpdate(value);
    if (!result.ok) return result;
    try {
      updateSettings({ agentPermissions: result.settings });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    for (const listener of [...agentPermissionsListeners]) {
      try {
        listener(result.settings);
      } catch (error) {
        console.warn('[settings] agent permissions listener failed:', error);
      }
    }
    for (const wc of webContents.getAllWebContents()) {
      if (isPerson(wc.id)) wc.send('settings:agent-permissions-changed', result.settings);
    }
    return { ok: true, settings: result.settings };
  });

  ipcMain.handle('settings:get-voice-config', async () => {
    const settings = getSettings();
    return {
      enabled: Boolean(settings.voiceLockEnabled),
      voicePrint: settings.voicePrint ?? null,
    };
  });

  ipcMain.handle('settings:set-voice-lock-enabled', async (event, enabled: boolean) => {
    updateSettings({ voiceLockEnabled: Boolean(enabled) });
    broadcastVoiceConfigChanged(event.sender.id);
    return { ok: true };
  });

  ipcMain.handle('settings:set-voice-print', async (event, voicePrint: VoicePrint | null) => {
    if (voicePrint) updateSettings({ voicePrint });
    else clearVoicePrint();
    broadcastVoiceConfigChanged(event.sender.id);
    return { ok: true };
  });

  ipcMain.handle('voicelock:enroll-start', async () => {
    for (const wc of webContents.getAllWebContents()) wc.send('voicelock:enroll-cmd', 'start');
    return { ok: true };
  });

  ipcMain.handle('voicelock:enroll-cancel', async () => {
    for (const wc of webContents.getAllWebContents()) wc.send('voicelock:enroll-cmd', 'cancel');
    return { ok: true };
  });

  ipcMain.on('voicelock:enroll-state', (event, state: unknown) => {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.id !== event.sender.id) wc.send('voicelock:enroll-state', state);
    }
  });

  ipcMain.on('voiceconfig:changed', (event) => {
    broadcastVoiceConfigChanged(event.sender.id);
  });

  ipcMain.handle('settings:get-voice-input', async () => {
    const settings = getSettings();
    return {
      voicePolishEnabled: Boolean(settings.voicePolishEnabled),
      voicePolishApiKeyConfigured: Boolean(settings.voicePolishApiKey),
      voicePolishBaseUrl: settings.voicePolishBaseUrl ?? '',
      voicePolishModel: settings.voicePolishModel ?? '',
      xfyunAsr: {
        appId: settings.xfyunAsr?.appId ?? '',
        apiKeyConfigured: Boolean(settings.xfyunAsr?.apiKey),
        apiSecretConfigured: Boolean(settings.xfyunAsr?.apiSecret),
      },
    };
  });

  ipcMain.handle('settings:set-voice-input', async (_event, patch: VoicePrefPatch) => {
    const result = buildVoicePrefUpdate(patch);
    if (!result.ok) return { ok: false, error: result.error };
    const next = result.next;
    if (next.xfyunAsr) {
      next.xfyunAsr = { ...(getSettings().xfyunAsr ?? {}), ...next.xfyunAsr };
    }
    try {
      updateSettings(next);
      broadcastVoiceInputChanged();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('settings:list-cli-inventory', async () => ({ ok: true, clis: listLocalCliInventory() }));

  ipcMain.handle('settings:get-orchestration', async () => {
    return normalizeOrchestrationSettings(getSettings().orchestration);
  });

  ipcMain.handle('settings:set-orchestration', async (_event, patch: OrchestrationSettingsPatch) => {
    const current = normalizeOrchestrationSettings(getSettings().orchestration);
    const result = buildOrchestrationSettingsUpdate(patch, current);
    if (!result.ok) return { ok: false, error: result.error };
    try {
      updateSettings({ orchestration: result.settings });
      broadcastOrchestrationSettingsChanged();
      return { ok: true, settings: result.settings };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
