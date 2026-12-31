import { BrowserWindow, dialog, webContents } from 'electron';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { appWindowSenderPolicy, createIpcGuard } from './validators.js';
import { listLocalCliInventory } from '../local-cli.js';
import { parseAgentPermissionsSettings, type AgentPermissionsSettings } from '../orchestration/agent-permissions.js';
import { parseCliEnvSettings, type CliEnvSettings } from '../local-tools/cli-env.js';
import {
  customKindOfRole, isAgentModelRole, isCustomTaskKindId, isTaskModelRole, parseAgentModelSetting, parseCustomTaskKind, parseTaskSkillBinding,
  type AgentModelRole, type AgentModelSetting, type CustomTaskKindId, type TaskModelRole,
} from '../agent-runtime/model-settings.js';
import { discoverSkills, inspectSkillDirectory } from '../agent-runtime/skill-bundle.js';
import { AGENT_SCHEDULING_KEYS, AGENT_SCHEDULING_MAX, DEFAULT_MEMORY_TIDY_UP, isAgentSchedulingValue, type MemoryTidyUpSettings } from '../orchestration/orchestration-settings.js';
import {
  getAgentPermissions,
  getCliEnvSettings,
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

/** Main-process observers of orchestration settings changes (e.g. Workstream autonomy follows workstreamAutoTeam). */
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

export function buildCliEnvUpdate(
  value: unknown,
): { ok: true; settings: CliEnvSettings } | { ok: false; error: string } {
  const parsed = parseCliEnvSettings(value);
  return parsed.ok ? { ok: true, settings: parsed.value } : parsed;
}

export interface RegisterSettingsIpcOptions {
  /** Only the person's own windows (main and settings) may change agent permissions. */
  isPersonSender?: (webContentsId: number) => boolean;
  /** Titles of the Workstreams with their own setting for a custom kind. */
  taskKindUsage?: (kind: CustomTaskKindId) => string[];
}

export interface OrchestrationSettingsPatch {
  swarmAutoTeam?: boolean;
  workstreamAutoTeam?: boolean;
  swarmAutoCleanup?: boolean;
  autoMemoryEnabled?: boolean;
  htmlWidgetsEnabled?: boolean;
  widgetCanvasEnabled?: boolean;
  agentBrowserEnabled?: boolean;
  memoryTidyUp?: Partial<MemoryTidyUpSettings>;
  maxRunningAgents?: number;
  maxRunningAgentsPerCli?: number;
  agentStallWarningMinutes?: number;
  /** One entry per role to change; null removes that role's global choice. */
  agentModels?: Partial<Record<AgentModelRole, AgentModelSetting | null>>;
  /** One entry per custom kind to add or change; null deletes it with its global setting. */
  taskKinds?: Partial<Record<CustomTaskKindId, { name: string; description: string } | null>>;
  /** One entry per task role to bind a SKILL.md name or local path; null removes the binding. */
  taskSkills?: Partial<Record<TaskModelRole, string | null>>;
}

const ORCHESTRATION_SETTING_KEYS = new Set([
  'swarmAutoTeam',
  'workstreamAutoTeam',
  'swarmAutoCleanup',
  'autoMemoryEnabled',
  'htmlWidgetsEnabled',
  'widgetCanvasEnabled',
  'agentBrowserEnabled',
  'memoryTidyUp',
  'agentModels',
  'taskKinds',
  'taskSkills',
  ...AGENT_SCHEDULING_KEYS,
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

  for (const key of ['swarmAutoTeam', 'workstreamAutoTeam', 'swarmAutoCleanup', 'autoMemoryEnabled', 'htmlWidgetsEnabled', 'widgetCanvasEnabled', 'agentBrowserEnabled'] as const) {
    if (!Object.prototype.hasOwnProperty.call(patchObj, key)) continue;
    if (typeof patchObj[key] !== 'boolean') return { ok: false, error: `${key} must be a boolean` };
    // swarmAutoTeam defaults off, so only turning it on is stored; the others default on.
    if (key === 'swarmAutoTeam') {
      if (patchObj[key]) next.swarmAutoTeam = true;
      else delete next.swarmAutoTeam;
    } else if (patchObj[key]) delete next[key];
    else next[key] = false;
  }

  for (const key of AGENT_SCHEDULING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patchObj, key)) continue;
    const value = patchObj[key];
    if (!isAgentSchedulingValue(key, value)) return { ok: false, error: `${key} must be an integer from 0 to ${AGENT_SCHEDULING_MAX[key]}` };
    next[key] = value;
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
    if (fields.cli !== undefined && fields.cli !== 'codex' && fields.cli !== 'claude' && fields.cli !== 'pi') return { ok: false, error: 'memoryTidyUp.cli is invalid' };
    next.memoryTidyUp = { ...(next.memoryTidyUp ?? DEFAULT_MEMORY_TIDY_UP), ...fields } as MemoryTidyUpSettings;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, 'taskKinds')) {
    const value = patchObj.taskKinds;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'taskKinds must be an object' };
    let kinds = next.taskKinds ?? [];
    for (const [id, raw] of Object.entries(value)) {
      if (raw === null) { kinds = kinds.filter((kind) => kind.id !== id); continue; }
      const parsed = parseCustomTaskKind(id, raw, kinds);
      if (!parsed.ok) return parsed;
      kinds = kinds.some((kind) => kind.id === id) ? kinds.map((kind) => (kind.id === id ? parsed.kind : kind)) : [...kinds, parsed.kind];
    }
    next.taskKinds = kinds;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, 'agentModels')) {
    const value = patchObj.agentModels;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'agentModels must be an object' };
    const agentModels = { ...next.agentModels };
    for (const [role, raw] of Object.entries(value)) {
      if (!isAgentModelRole(role)) return { ok: false, error: `unknown agent model role: ${role}` };
      if (raw === null) { delete agentModels[role]; continue; }
      const custom = customKindOfRole(role);
      if (custom && !next.taskKinds?.some((kind) => kind.id === custom)) return { ok: false, error: '这个任务类型已被删除' };
      const parsed = parseAgentModelSetting(role, raw);
      if (!parsed.ok) return parsed;
      agentModels[role] = parsed.setting;
    }
    next.agentModels = agentModels;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, 'taskSkills')) {
    const value = patchObj.taskSkills;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'taskSkills must be an object' };
    const taskSkills = { ...next.taskSkills };
    for (const [role, raw] of Object.entries(value)) {
      if (!isTaskModelRole(role)) return { ok: false, error: `unknown task skill role: ${role}` };
      if (raw === null || raw === '') { delete taskSkills[role]; continue; }
      const custom = customKindOfRole(role);
      if (custom && !next.taskKinds?.some((kind) => kind.id === custom)) return { ok: false, error: '这个任务类型已被删除' };
      const parsed = parseTaskSkillBinding(role, raw);
      if (!parsed.ok) return parsed;
      if (parsed.skill) taskSkills[role] = parsed.skill;
      else delete taskSkills[role];
    }
    next.taskSkills = taskSkills;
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
  // No callback means no window has been authorized; every settings channel denies.
  const isPerson = (id: number) => options.isPersonSender?.(id) ?? false;
  const ipc = createIpcGuard(appWindowSenderPolicy(isPerson));

  ipc.handle('settings:get-agent-permissions', async () => ({ ok: true, settings: getAgentPermissions() }));

  ipc.handle('settings:set-agent-permissions', async (_event, value: unknown) => {
    const result = buildAgentPermissionsUpdate(value);
    if (!result.ok) return result;
    try {
      await updateSettings({ agentPermissions: result.settings });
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

  ipc.handle('settings:get-cli-env', async () => ({ ok: true, settings: getCliEnvSettings() }));

  ipc.handle('settings:set-cli-env', async (_event, value: unknown) => {
    const result = buildCliEnvUpdate(value);
    if (!result.ok) return result;
    try {
      await updateSettings({ cliEnv: Object.keys(result.settings).length ? result.settings : undefined });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    for (const wc of webContents.getAllWebContents()) {
      if (isPerson(wc.id)) wc.send('settings:cli-env-changed', result.settings);
    }
    return { ok: true, settings: result.settings };
  });

  ipc.handle('settings:get-voice-config', async () => {
    const settings = getSettings();
    return {
      enabled: Boolean(settings.voiceLockEnabled),
      voicePrint: settings.voicePrint ?? null,
    };
  });

  ipc.handle('settings:set-voice-lock-enabled', async (event, enabled: boolean) => {
    await updateSettings({ voiceLockEnabled: enabled });
    broadcastVoiceConfigChanged(event.sender.id);
    return { ok: true };
  });

  ipc.handle('settings:set-voice-print', async (event, voicePrint: VoicePrint | null) => {
    if (voicePrint) await updateSettings({ voicePrint });
    else await clearVoicePrint();
    broadcastVoiceConfigChanged(event.sender.id);
    return { ok: true };
  });

  ipc.handle('voicelock:enroll-start', async () => {
    for (const wc of webContents.getAllWebContents()) wc.send('voicelock:enroll-cmd', 'start');
    return { ok: true };
  });

  ipc.handle('voicelock:enroll-cancel', async () => {
    for (const wc of webContents.getAllWebContents()) wc.send('voicelock:enroll-cmd', 'cancel');
    return { ok: true };
  });

  ipc.on('voicelock:enroll-state', (event, state: unknown) => {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.id !== event.sender.id) wc.send('voicelock:enroll-state', state);
    }
  });

  ipc.on('voiceconfig:changed', (event) => {
    broadcastVoiceConfigChanged(event.sender.id);
  });

  ipc.handle('settings:get-voice-input', async () => {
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

  ipc.handle('settings:set-voice-input', async (_event, patch: VoicePrefPatch) => {
    const result = buildVoicePrefUpdate(patch);
    if (!result.ok) return { ok: false, error: result.error };
    const next = result.next;
    try {
      await updateSettings(current => next.xfyunAsr
        ? { ...next, xfyunAsr: { ...current.xfyunAsr, ...next.xfyunAsr } } : next);
      broadcastVoiceInputChanged();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipc.handle('settings:list-cli-inventory', async () => ({ ok: true, clis: listLocalCliInventory() }));

  ipc.handle(
    'settings:get-orchestration',
    async () => normalizeOrchestrationSettings(getSettings().orchestration),
    () => normalizeOrchestrationSettings(undefined),
  );

  ipc.handle('settings:task-kind-usage', async (_event, kind: unknown) => (isCustomTaskKindId(kind)
    ? { ok: true, workstreams: options.taskKindUsage?.(kind) ?? [] }
    : { ok: false, error: '任务类型的编号无效' }));

  ipc.handle('settings:list-skills', async (_event, payload: unknown) => {
    const rawRoot = payload && typeof payload === 'object' && typeof (payload as { projectRoot?: unknown }).projectRoot === 'string'
      ? (payload as { projectRoot: string }).projectRoot.trim()
      : '';
    if (rawRoot && !isAbsolute(rawRoot)) return { ok: false, error: 'projectRoot 必须是绝对路径' };
    return { ok: true, skills: discoverSkills({ projectRoot: rawRoot || null }) };
  });

  ipc.handle('settings:pick-skill-dir', async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const rawDefault = payload && typeof payload === 'object' && typeof (payload as { defaultPath?: unknown }).defaultPath === 'string'
      ? (payload as { defaultPath: string }).defaultPath.trim()
      : '';
    const openOpts = {
      title: '选择包含 SKILL.md 的技能目录',
      properties: ['openDirectory' as const],
      defaultPath: rawDefault || homedir(),
    };
    const res = win ? await dialog.showOpenDialog(win, openOpts) : await dialog.showOpenDialog(openOpts);
    if (res.canceled || res.filePaths.length === 0) return { ok: true, canceled: true as const };
    const picked = res.filePaths[0]!;
    const inspected = inspectSkillDirectory(picked);
    if (!inspected) return { ok: false, error: `所选目录中未找到 SKILL.md：${picked}` };
    return { ok: true, canceled: false as const, dirPath: inspected.dirPath, name: inspected.name, description: inspected.description };
  });

  ipc.handle('settings:set-orchestration', async (_event, patch: OrchestrationSettingsPatch) => {
    try {
      const saved = await updateSettings(current => {
        const result = buildOrchestrationSettingsUpdate(patch, normalizeOrchestrationSettings(current.orchestration));
        if (!result.ok) throw new Error(result.error);
        return { orchestration: result.settings };
      });
      broadcastOrchestrationSettingsChanged();
      return { ok: true, settings: saved.orchestration };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
