// Renderer mirror of electron/local-tools/cli-env.ts plus KEY=VALUE draft parsing/formatting.
import type { CliEnvMap, CliEnvSettings } from '../types';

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

export function normalizeCliEnvSettings(value: unknown): CliEnvSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: CliEnvSettings = {};
  for (const [cliId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const map: CliEnvMap = {};
    let count = 0;
    for (const [key, raw] of Object.entries(entry as Record<string, unknown>)) {
      if (count >= MAX_CLI_ENV_VARS) break;
      if (!validCliEnvKey(key) || typeof raw !== 'string' || !validCliEnvValue(raw)) continue;
      map[key] = raw;
      count += 1;
    }
    if (Object.keys(map).length > 0) out[cliId] = map;
  }
  return out;
}

/** Parses KEY=VALUE lines (or whitespace-separated pairs with optional single/double quotes). */
export function parseCliEnvDraft(
  text: string,
): { ok: true; env: CliEnvMap } | { ok: false; error: string } {
  if (text.length > MAX_CLI_ENV_DRAFT_LENGTH) {
    return { ok: false, error: '环境变量内容过长，请精简后再保存。' };
  }
  const env: CliEnvMap = {};
  const src = text;
  let i = 0;
  let count = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i += 1;
    if (i >= src.length) break;
    // Allow '#' comment lines for readability.
    if (src[i] === '#') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
      continue;
    }
    const keyStart = i;
    while (i < src.length && src[i] !== '=' && !/\s/.test(src[i]!)) i += 1;
    const key = src.slice(keyStart, i);
    if (i >= src.length || src[i] !== '=') {
      return { ok: false, error: `缺少“=”：请写成 KEY=VALUE 的格式（${key || '空行'}）。` };
    }
    if (!ENV_KEY_RE.test(key)) {
      return { ok: false, error: `变量名无效：${key}（只能包含字母、数字和下划线，且不能以数字开头）。` };
    }
    if (isReservedCliEnvKey(key)) {
      return { ok: false, error: `不能覆盖系统或应用保留变量：${key}。` };
    }
    i += 1; // skip '='
    let value = '';
    let quote: '"' | "'" | null = null;
    while (i < src.length) {
      const ch = src[i]!;
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < src.length && ('"\\'.includes(src[i + 1]!))) {
          value += src[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      value += ch;
      i += 1;
    }
    if (quote) return { ok: false, error: `变量 ${key} 的引号未闭合。` };
    if (!validCliEnvValue(value)) {
      return { ok: false, error: `变量 ${key} 的值过长或包含非法控制字符。` };
    }
    if (!(key in env)) count += 1;
    if (count > MAX_CLI_ENV_VARS) {
      return { ok: false, error: `单个 CLI 最多配置 ${MAX_CLI_ENV_VARS} 个环境变量。` };
    }
    env[key] = value;
  }
  return { ok: true, env };
}

/** Formats env entries one per line; quotes values containing whitespace or quote characters. */
export function stringifyCliEnvDraft(env: Readonly<CliEnvMap> | undefined): string {
  if (!env) return '';
  return Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      if (value === '' || /[\s"'\\#]/.test(value)) {
        return `${key}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return `${key}=${value}`;
    })
    .join('\n');
}

/** Names only (never values), safe for inline previews. */
export function cliEnvKeyNames(env: Readonly<CliEnvMap> | undefined): string[] {
  if (!env) return [];
  return Object.keys(env).sort((a, b) => a.localeCompare(b));
}
