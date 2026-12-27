import type { AgentQuestion } from '../orchestration/agent-session-driver.js';
import type { WorkerTimelineEvent } from '../orchestration/worker-timeline.js';

const REDACTED = '<redacted>';

export const credentialName =
  /[\w-]*(?:API[-_]?KEY|ACCESS[-_]?KEY|SECRET(?:[-_]?KEY)?|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PWD|CREDENTIAL|COOKIE|PRIVATE[-_]?KEY)/;

const queryCredential = new RegExp(String.raw`((?:^|&)(?:[\w-]+\.)*${credentialName.source}[ \t]*=)[^&]+`, 'gi');

// An argv element is already decoded by the shell. Inside a URL value even
// quotes, whitespace and operators are data. Leave scripts to their own parser.
export function redactArgumentQuery(argument: string): string {
  return argument.replace(
    /^((?:[\w.-]+=)?(?:[a-z][\w+.-]*:\/\/[^?#]*|[\w./%~-]*)\?)([^#]*)/i,
    (_, head, query: string) => head + query.replace(queryCredential, '$1***'),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface SecretMatcher {
  secrets: readonly string[];
  pattern: RegExp;
  maxLength: number;
}

function buildSecretMatcher(secrets: readonly string[]): SecretMatcher | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0 && !seen.has(secret)) {
      seen.add(secret);
      unique.push(secret);
    }
  }
  if (unique.length === 0) return null;
  // Single-pass longest-first alternation prevents a shorter secret from partially rewriting a
  // longer secret, and protects `<redacted>` itself so repeated redaction stays idempotent.
  const overlapsPlaceholder = unique.some((secret) => REDACTED.includes(secret));
  const terms = overlapsPlaceholder && !seen.has(REDACTED) ? [...unique, REDACTED] : [...unique];
  terms.sort((a, b) => b.length - a.length);
  return {
    secrets: unique,
    pattern: new RegExp(terms.map(escapeRegExp).join('|'), 'g'),
    maxLength: Math.max(...unique.map((secret) => secret.length)),
  };
}

function createSecretRedactor(secrets: readonly string[]): ((text: string) => string) | null {
  const matcher = buildSecretMatcher(secrets);
  if (!matcher) return null;
  const { pattern } = matcher;
  return (text: string) => (text ? text.replace(pattern, REDACTED) : text);
}

/** A held tail this long is masked on release; shorter ones cannot meaningfully identify a secret. */
const PARTIAL_SECRET_MASK_MIN = 4;

/**
 * Redacts a stream whose secrets may be split across chunks. `push` returns only text that can no
 * longer become part of a secret and holds back a tail that is a proper prefix of one, so stored
 * output never contains a secret fragment and stays append-only (stable read cursors).
 */
export class StreamingSecretRedactor {
  private pending = '';
  private readonly matcher: SecretMatcher | null;

  constructor(secrets: readonly string[]) {
    this.matcher = buildSecretMatcher(secrets);
  }

  push(chunk: string): string {
    const matcher = this.matcher;
    if (!matcher) return chunk;
    const text = this.pending + chunk;
    let out = '';
    let pos = 0;
    for (const match of text.matchAll(matcher.pattern)) {
      // A shorter secret matched where a longer one may still be arriving: hold from here.
      if (this.isIncompletePrefix(text.slice(match.index))) break;
      out += text.slice(pos, match.index) + REDACTED;
      pos = match.index + match[0].length;
    }
    const rest = text.slice(pos);
    let hold = 0;
    for (let k = Math.min(matcher.maxLength - 1, rest.length); k > 0; k -= 1) {
      if (this.isIncompletePrefix(rest.slice(rest.length - k))) {
        hold = k;
        break;
      }
    }
    this.pending = rest.slice(rest.length - hold);
    return out + rest.slice(0, rest.length - hold);
  }

  /** The held tail as it would be released now, without consuming it. */
  peek(): string {
    return this.pending.length >= PARTIAL_SECRET_MASK_MIN ? REDACTED : this.pending;
  }

  /** Releases the held tail once no further input can complete it. */
  flush(): string {
    const released = this.peek();
    this.pending = '';
    return released;
  }

  private isIncompletePrefix(text: string): boolean {
    const matcher = this.matcher!;
    if (text.length >= matcher.maxLength) return false;
    return matcher.secrets.some((secret) => secret.length > text.length && secret.startsWith(text));
  }
}

/**
 * A bounded, append-only, already-redacted output buffer paged by absolute cursors. Text is
 * redacted as it streams in, so trimming the front or paging never exposes a secret fragment and
 * earlier cursors keep pointing at the same characters.
 */
export class RedactedOutputBuffer {
  private text = '';
  private offset = 0;
  private stream: StreamingSecretRedactor;

  constructor(private readonly secrets: readonly string[], private readonly limit: number) {
    this.stream = new StreamingSecretRedactor(secrets);
  }

  reset(): void {
    this.text = '';
    this.offset = 0;
    this.stream = new StreamingSecretRedactor(this.secrets);
  }

  append(chunk: string): void {
    this.store(this.stream.push(chunk));
  }

  /** Releases a held partial-secret tail; call once the producing turn can no longer append. */
  settle(): void {
    this.store(this.stream.flush());
  }

  slice(cursor: number, limit: number, screen: boolean): {
    text: string; cursor: number; nextCursor: number; truncated: boolean; hasMore: boolean;
  } {
    const end = this.offset + this.text.length;
    const start = screen ? this.offset : Math.min(Math.max(Math.floor(cursor), this.offset), end);
    const size = Math.max(1, Math.min(256_000, Math.floor(limit)));
    const text = this.text.slice(start - this.offset, screen ? undefined : start - this.offset + size);
    return { text, cursor: start, nextCursor: start + text.length, truncated: cursor < this.offset, hasMore: start + text.length < end };
  }

  private store(text: string): void {
    if (!text) return;
    this.text += text;
    const overflow = this.text.length - this.limit;
    if (overflow > 0) {
      this.offset += overflow;
      this.text = this.text.slice(overflow);
    }
  }
}

/** Replaces every credential the driver was launched with in a single, longest-first, idempotent pass. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text) return text;
  const redact = createSecretRedactor(secrets);
  return redact ? redact(text) : text;
}

/** Redacts every string inside a timeline event before it leaves the driver. */
export function redactTimelineEvent(event: WorkerTimelineEvent, secrets: readonly string[]): WorkerTimelineEvent {
  const redact = createSecretRedactor(secrets);
  if (!redact) return event;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
    }
    return value;
  };
  return walk(event) as WorkerTimelineEvent;
}

/** Redacts every user-visible string inside native agent question cards before leaving a driver. */
export function redactAgentQuestions(questions: AgentQuestion[], secrets: readonly string[]): AgentQuestion[] {
  const redact = createSecretRedactor(secrets);
  if (!redact) return questions;
  return questions.map((question) => ({
    ...question,
    header: redact(question.header),
    prompt: redact(question.prompt),
    options: question.options.map((option) => ({
      label: redact(option.label),
      description: redact(option.description),
    })),
  }));
}

/** The Aha MCP credentials in a launch environment (plus any explicit secrets), which no transcript, diff, or error may show. */
export function ahaMcpSecrets(
  env: Readonly<Record<string, string>> | undefined,
  extraSecrets?: readonly string[],
): string[] {
  const candidates = [
    env?.AHA_WORKER_TOKEN,
    env?.AHA_SESSION_TOKEN,
    env?.AHA_AGENT_HOOK_TOKEN,
    env?.AHA_SWARM_TOKEN,
    env?.AHA_WS_TOKEN,
    env?.AHA_AGENT_TOKEN,
    ...(extraSecrets ?? []),
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of candidates) {
    if (typeof value === 'string' && value.length > 0 && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/**
 * Audit messages and previews are readable by other workers and the renderer, so they must never
 * carry a per-dispatch capability token.
 */
export function redactDispatchCapability(text: string, capability?: string | null): string {
  if (!capability) {
    return text;
  }
  return text.split(capability).join('<redacted>');
}
