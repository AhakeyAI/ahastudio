// Ported from stablyai/orca (9632b2a32d1) src/shared/crash-reporting/crash-report-redaction.ts
// (redactSecretLike) — MIT. See THIRD_PARTY_NOTICES.md.
// Secret-looking text never lands in a memory file, and a history row that had to redact one
// can't be undone (Undo would write the placeholder back).
import { redactSecrets } from '../agent-drivers/secret-redaction.js'

// Project Brain's refusal patterns, kept so nothing it refused is accepted now.
const CREDENTIALS = [
  /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{16,}/i,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\beyJ[\w-]{5,}\.[\w-]{8,}\.[\w-]{8,}/,
  /\bbearer\s+[a-z0-9._~+/=-]{12,}/i,
  /-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^/\s:]+:[^/\s@]+@/i,
  /\b(?:[a-z0-9]+[_-])*(?:api[_-]?key|token|passw(?:or)?d|secret)["']?\s*[:=]\s*["']?(?:[^\s"'`<>()[\]{}|;,]{12,}|(?=[^\s"'`]*[a-z])(?=[^\s"'`]*\d)[^\s"'`]{8,})/i,
]

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprse]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
]
const CREDENTIAL_URL_PATTERN = /\b[A-Za-z0-9._%+-]+:[A-Za-z0-9._%+-]+@(?=[^/\s]+)/g
const SECRET_KEY = String.raw`(?:[A-Za-z0-9_]+_)?(?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|secret|password|account[_-]?key|access[_-]?key|private[_-]?key)`
const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  String.raw`\b(${SECRET_KEY})(?:\\?["'])?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s,;]+)`, 'gi')

/** `value` with tokens, keys, credentialed URLs and `password=`-style assignments redacted, and
 *  the host's launch credentials replaced; nothing else touched. */
export function redactSecretLike(value: string, secrets: readonly string[] = []): string {
  let redacted = value.replace(CREDENTIAL_URL_PATTERN, '[redacted-credential]@')
  redacted = redacted.replace(SECRET_ASSIGNMENT_PATTERN, (_match, key: string) => `${key}=[redacted]`)
  for (const pattern of SECRET_PATTERNS) redacted = redacted.replace(pattern, '[redacted-secret]')
  return redactSecrets(redacted, secrets)
}

/** Whether a line would be refused for looking like it holds a credential. */
export function looksSecret(value: string, secrets: readonly string[] = []): boolean {
  return redactSecretLike(value, secrets) !== value || CREDENTIALS.some(pattern => pattern.test(value))
}
