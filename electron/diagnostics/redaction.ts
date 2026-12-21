import { redactSecrets } from '../agent-drivers/secret-redaction.js';

/**
 * Redaction shared by every runtime log, crash breadcrumb and diagnostic bundle. Two layers run on
 * every string: the exact secrets the app currently knows (voice/ASR keys, control-plane tokens,
 * launch credentials) and generic credential shapes, so a secret the app never registered (an
 * Authorization header echoed by a CLI, an API key in an env dump) is still masked.
 */

export const REDACTED = '<redacted>';

export type SecretProvider = () => readonly (string | undefined | null)[] | undefined | null;

const providers = new Set<SecretProvider>();

/** Registers a live source of exact secrets; returns an unregister function. */
export function registerSecretProvider(provider: SecretProvider): () => void {
  providers.add(provider);
  return () => { providers.delete(provider); };
}

/** Exact secrets known right now. A throwing provider never blocks logging. */
export function dynamicSecrets(extra: readonly (string | undefined | null)[] = []): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    // Very short values would mask ordinary words; real credentials are longer.
    if (typeof value === 'string' && value.trim().length >= 6) out.add(value);
  };
  for (const provider of providers) {
    try {
      for (const value of provider() ?? []) add(value);
    } catch { /* a broken provider must not break redaction */ }
  }
  for (const value of extra) add(value);
  return [...out];
}

const SECRET_KEY = String.raw`[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|api[_-]?secret|secret|token|password|passwd|pwd|credential|authorization|auth[_-]?key|access[_-]?key|private[_-]?key|session[_-]?key|cookie)[A-Za-z0-9_.-]*`;

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Private key blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  // Authorization schemes.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Well-known token shapes (OpenAI / Anthropic style keys, GitHub, Slack, AWS, Google, JWT).
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Credentials embedded in URLs: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`],
  // JSON-ish "apiKey": "value"
  [new RegExp(String.raw`("${SECRET_KEY}"\s*:\s*")(?:[^"\\]|\\.)+(")`, 'gi'), `$1${REDACTED}$2`],
  // key=value / key: value (env dumps, query strings, CLI flags).
  // Pure numbers (token counts, sizes) are not credentials.
  [new RegExp(String.raw`(\b${SECRET_KEY}\s*[=:]\s*)(["']?)(?![0-9.]+(?:[\s"'&,;<>]|$))[^\s"'&,;<>]{4,}`, 'gi'), `$1$2${REDACTED}`],
  // --token value / --api-key value
  [new RegExp(String.raw`(--${SECRET_KEY}[\s=]+)(["']?)[^\s"']{4,}`, 'gi'), `$1$2${REDACTED}`],
];

/** Masks known secrets and credential shapes. Idempotent and never throws. */
export function redactText(text: string, extraSecrets: readonly (string | undefined | null)[] = []): string {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  try {
    let out = redactSecrets(text, dynamicSecrets(extraSecrets));
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  } catch {
    return '<redaction failed>';
  }
}

const SECRET_FIELD = new RegExp(`^${SECRET_KEY}$`, 'i');

/** Deep-redacts a JSON-like value; fields named like credentials are masked whole. */
export function redactValue<T>(value: T, extraSecrets: readonly (string | undefined | null)[] = [], depth = 0): T {
  if (depth > 32) return '<truncated>' as unknown as T;
  if (typeof value === 'string') return redactText(value, extraSecrets) as unknown as T;
  if (Array.isArray(value)) return value.map(entry => redactValue(entry, extraSecrets, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_FIELD.test(key) && typeof entry === 'string' && entry
        ? REDACTED
        : redactValue(entry, extraSecrets, depth + 1);
    }
    return out as T;
  }
  return value;
}

export interface SerializedError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

/** A plain, size-bounded description of anything thrown. */
export function serializeError(error: unknown, maxStack = 8_000): SerializedError {
  try {
    if (error instanceof Error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        name: error.name || 'Error',
        message: String(error.message ?? '').slice(0, 4_000),
        ...(typeof code === 'string' ? { code } : {}),
        ...(error.stack ? { stack: String(error.stack).slice(0, maxStack) } : {}),
      };
    }
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>;
      return {
        name: typeof record.name === 'string' ? record.name : 'NonError',
        message: typeof record.message === 'string' ? record.message.slice(0, 4_000) : safeJson(error).slice(0, 4_000),
      };
    }
    return { name: 'NonError', message: String(error).slice(0, 4_000) };
  } catch {
    return { name: 'NonError', message: '<unserializable>' };
  }
}

export function safeJson(value: unknown): string {
  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_key, entry) => {
      if (typeof entry === 'bigint') return entry.toString();
      if (entry instanceof Error) return serializeError(entry);
      if (entry && typeof entry === 'object') {
        if (seen.has(entry)) return '[Circular]';
        seen.add(entry);
      }
      return entry;
    }) ?? String(value);
  } catch {
    return '<unserializable>';
  }
}
