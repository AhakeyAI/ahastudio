import { z } from 'zod';

/**
 * One table of argument schemas and safe fallbacks for the hardened desktop/settings/dialog/ASR/
 * window/diagnostics channels. A fallback keeps the channel's original return shape, so a refused
 * call looks like an ordinary "nothing happened" to existing renderer code.
 */

export type IpcRejection = 'unauthorized' | 'invalid' | 'stopping';

export const IPC_REJECTION_MESSAGES: Record<IpcRejection, string> = {
  unauthorized: 'Sender is not an authorized application window',
  invalid: 'Invalid IPC payload',
  stopping: '应用正在退出',
};

export const MAX_IPC_PATH = 4096;
export const catalogScope = z.union([
  z.strictObject({ onboarding: z.literal(true) }),
  z.strictObject({ instanceId: z.uuid() }),
  z.strictObject({ workstreamId: z.string().min(1).max(128) }),
  z.strictObject({ pickedFolder: z.string().min(1).max(4096) }),
]);
export type CatalogScope = z.infer<typeof catalogScope>;

const MiB = 1024 * 1024;

/** Any JSON-like value whose serialized form stays under `maxChars`; detailed checks stay in the handler. */
export function boundedJson(maxChars: number) {
  return z.unknown().refine((value) => {
    try {
      return (JSON.stringify(value ?? null) ?? '').length <= maxChars;
    } catch {
      return false;
    }
  }, { message: 'payload too large' });
}

const sessionId = z.string().max(200);
const okFalse = (_reason: IpcRejection, error: string) => ({ ok: false, error });

export const rendererErrorReportSchema = z.object({
  boundaryId: z.string().min(1).max(120),
  name: z.string().max(200).optional(),
  message: z.string().max(4_000),
  stack: z.string().max(16_000).optional(),
  componentStack: z.string().max(16_000).optional(),
  url: z.string().max(2_048).optional(),
}).strict();

export type RendererErrorReport = z.infer<typeof rendererErrorReportSchema>;

export interface IpcChannelSpec {
  /** Positional arguments after trailing `undefined`s are dropped; extra arguments are refused. */
  args: z.ZodType<unknown[]>;
  /** Refused once shutdown starts, and tracked so shutdown waits for accepted calls. */
  write?: boolean;
  /** Return value for a refused call, in the channel's original shape. */
  reject: (reason: IpcRejection, error: string) => unknown;
}

const spec = (args: z.ZodType<unknown[]>, reject: IpcChannelSpec['reject'], write = false): IpcChannelSpec => ({ args, reject, write });

export const IPC_CHANNELS = {
  // Main window only.
  'dialog:pick-cwd': spec(z.tuple([]), () => null),
  'dialog:pick-folder': spec(z.tuple([z.object({ defaultPath: z.string().max(MAX_IPC_PATH).nullish() }).strict().optional()]), () => null),
  'dialog:confirm-cwd': spec(z.tuple([z.object({ path: z.string().max(MAX_IPC_PATH) }).strict()]), () => null),
  'dialog:add-dropped-folder': spec(z.tuple([z.object({ path: z.string().max(MAX_IPC_PATH) }).strict()]), () => ({ ok: false, reason: 'invalid' })),
  'dialog:list-dir': spec(
    z.tuple([z.object({ path: z.string().max(MAX_IPC_PATH).nullish(), showHidden: z.boolean().nullish() }).strict().optional()]),
    () => ({ ok: false, error: '无效的路径' }),
  ),
  'asr:available': spec(z.tuple([]), (_reason, error) => ({ ok: false, available: false, provider: 'xfyun-iat', error })),
  'asr:stream-start': spec(
    z.tuple([z.object({ lang: z.enum(['auto', 'zh', 'en']).nullish(), includePreRoll: z.boolean().nullish() }).strict().optional()]),
    okFalse,
  ),
  'asr:stream-frame': spec(z.tuple([z.instanceof(ArrayBuffer), z.boolean().optional()]), () => undefined),
  'asr:stream-finish': spec(z.tuple([sessionId]), okFalse),
  'asr:stream-cancel': spec(z.tuple([sessionId.optional()]), okFalse),
  'asr:polish-text': spec(z.tuple([z.string().max(20_000)]), (_reason, error) => ({ ok: false, error, text: '' })),

  // Any application window (main or settings).
  'app:version': spec(z.tuple([]), () => ''),
  'app:info': spec(z.tuple([]), () => ({ name: '', version: '', electron: '', chrome: '', node: '', os: '' })),
  'clipboard:read': spec(z.tuple([]), () => ({ text: '', hasImage: false })),
  'clipboard:write-text': spec(z.tuple([z.string().max(16 * MiB)]), () => undefined),
  'app:relaunch': spec(z.tuple([]), () => undefined, true),
  'mic:request-permission': spec(z.tuple([]), () => false),
  'theme:set-source': spec(z.tuple([z.enum(['system', 'light', 'dark'])]), () => ({ shouldUseDarkColors: false })),
  'settings:get-ui-preferences': spec(z.tuple([]), () => ({ handheldMode: 'auto' })),
  'settings:set-ui-preferences': spec(z.tuple([boundedJson(4_096)]), okFalse, true),
  'settings:get-agent-permissions': spec(z.tuple([]), okFalse),
  'settings:set-agent-permissions': spec(z.tuple([boundedJson(64 * 1024)]), okFalse, true),
  'settings:get-cli-env': spec(z.tuple([]), okFalse),
  'settings:set-cli-env': spec(z.tuple([boundedJson(64 * 1024)]), okFalse, true),
  'settings:get-voice-config': spec(z.tuple([]), () => ({ enabled: false, voicePrint: null })),
  'settings:set-voice-lock-enabled': spec(z.tuple([z.boolean()]), okFalse, true),
  'settings:set-voice-print': spec(z.tuple([boundedJson(512 * 1024)]), okFalse, true),
  'voicelock:enroll-start': spec(z.tuple([]), okFalse),
  'voicelock:enroll-cancel': spec(z.tuple([]), okFalse),
  'voicelock:enroll-state': spec(z.tuple([boundedJson(16 * 1024)]), () => undefined),
  'voiceconfig:changed': spec(z.tuple([]), () => undefined),
  'settings:windows-speech': spec(z.tuple([
    z.enum(['check', 'status', 'download', 'cancel', 'local', 'cloud', 'text']), z.uuid().optional(),
  ]), okFalse, true),
  'settings:get-voice-input': spec(z.tuple([]), () => ({
    voicePolishEnabled: false,
    voicePolishApiKeyConfigured: false,
    voicePolishBaseUrl: '',
    voicePolishModel: '',
    xfyunAsr: { appId: '', apiKeyConfigured: false, apiSecretConfigured: false },
  })),
  'settings:set-voice-input': spec(z.tuple([boundedJson(16 * 1024)]), okFalse, true),
  'settings:list-cli-inventory': spec(z.tuple([]), (_reason, error) => ({ ok: false, error, clis: [] })),
  'settings:get-orchestration': spec(z.tuple([]), okFalse),
  'settings:task-kind-usage': spec(z.tuple([z.string().max(40)]), okFalse),
  'settings:set-orchestration': spec(z.tuple([boundedJson(16 * 1024)]), okFalse, true),
  'settings:open-window': spec(z.tuple([z.object({ focus: z.string().max(40).nullish() }).strict().optional()]), okFalse),
  'settings:close-window': spec(z.tuple([]), () => ({ ok: false })),
  'window:minimize': spec(z.tuple([]), () => ({ ok: false })),
  'window:toggle-maximize': spec(z.tuple([]), () => ({ ok: false })),
  'window:close': spec(z.tuple([]), () => ({ ok: false })),
  'window:is-maximized': spec(z.tuple([]), () => false),
  'window:set-canvas-colors': spec(z.tuple([boundedJson(4_096)]), okFalse, true),
  'diagnostics:report-renderer-error': spec(z.tuple([rendererErrorReportSchema]), okFalse),
  'diagnostics:export-bundle': spec(z.tuple([]), okFalse),
  'diagnostics:open-logs-dir': spec(z.tuple([]), okFalse),
  'diagnostics:persistence-state': spec(z.tuple([]), () => null),
} satisfies Record<string, IpcChannelSpec>;

export type HardenedChannel = keyof typeof IPC_CHANNELS;
