// Per-CLI default environment variables: strict validation and shell-free injection rules.
// Mirrored in src/lib/cli-env.ts so the settings editor validates with the exact same rules.
import { isLocalCliId, type LocalCliId } from './catalog.js';

export type CliEnvMap = Record<string, string>;
export type CliEnvSettings = Partial<Record<LocalCliId, CliEnvMap>>;

export const MAX_CLI_ENV_VARS = 32;
export const MAX_CLI_ENV_VALUE_LENGTH = 4_096;
export const MAX_CLI_ENV_DRAFT_LENGTH = 16_384;

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0A-\x1F\x7F]/;

const RESERVED_PREFIXES = ['AHA_', 'VIBE_MEET_', 'ELECTRON_', 'VITE_', 'LD_', 'DYLD_'] as const;
const RESERVED_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_CHANNEL_FD',
  'NODE_UNIQUE_ID',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SHELL',
  'TERM',
  'COLORTERM',
  'IFS',
]);

export function isReservedCliEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return RESERVED_KEYS.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function validCliEnvKey(key: string): boolean {
  return ENV_KEY_RE.test(key) && !isReservedCliEnvKey(key);
}

export function validCliEnvValue(value: string): boolean {
  return value.length <= MAX_CLI_ENV_VALUE_LENGTH && !CONTROL_CHAR_RE.test(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function normalizeCliEnvMap(value: unknown): CliEnvMap {
  const out: CliEnvMap = {};
  let count = 0;
  for (const [key, raw] of Object.entries(recordOf(value))) {
    if (count >= MAX_CLI_ENV_VARS) break;
    if (!validCliEnvKey(key) || typeof raw !== 'string' || !validCliEnvValue(raw)) continue;
    out[key] = raw;
    count += 1;
  }
  return out;
}

export function normalizeCliEnvSettings(value: unknown): CliEnvSettings {
  const out: CliEnvSettings = {};
  for (const [cliId, entry] of Object.entries(recordOf(value))) {
    if (!isLocalCliId(cliId)) continue;
    const map = normalizeCliEnvMap(entry);
    if (Object.keys(map).length > 0) out[cliId] = map;
  }
  return out;
}

/** Strict IPC parser: refuses unknown CLI ids, reserved keys, or malformed values. */
export function parseCliEnvSettings(value: unknown): { ok: true; value: CliEnvSettings } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'cliEnv must be an object' };
  }
  const raw = value as Record<string, unknown>;
  for (const [cliId, entry] of Object.entries(raw)) {
    if (!isLocalCliId(cliId)) return { ok: false, error: `unknown CLI ${cliId}` };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `cliEnv.${cliId} must be an object` };
    }
    const keys = Object.keys(entry);
    if (keys.length > MAX_CLI_ENV_VARS) {
      return { ok: false, error: `cliEnv.${cliId} exceeds ${MAX_CLI_ENV_VARS} variables` };
    }
    for (const key of keys) {
      if (!ENV_KEY_RE.test(key)) return { ok: false, error: `invalid env key ${key}` };
      if (isReservedCliEnvKey(key)) return { ok: false, error: `reserved env key ${key}` };
      const val = (entry as Record<string, unknown>)[key];
      if (typeof val !== 'string' || !validCliEnvValue(val)) {
        return { ok: false, error: `invalid env value for ${key}` };
      }
    }
  }
  return { ok: true, value: normalizeCliEnvSettings(raw) };
}

/** Safe env overlay to merge into a launched CLI process; reserved keys are never passed through. */
export function safeCliEnvOverlay(map: Readonly<CliEnvMap> | undefined): Record<string, string> {
  if (!map) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    if (validCliEnvKey(key) && validCliEnvValue(value)) out[key] = value;
  }
  return out;
}
