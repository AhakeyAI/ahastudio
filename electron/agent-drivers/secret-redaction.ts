import type { AgentQuestion } from '../orchestration/agent-session-driver.js';
import type { WorkerTimelineEvent } from '../orchestration/worker-timeline.js';

const REDACTED = '<redacted>';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createSecretRedactor(secrets: readonly string[]): ((text: string) => string) | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0 && !seen.has(secret)) {
      seen.add(secret);
      unique.push(secret);
    }
  }
  if (unique.length === 0) return null;
  const overlapsPlaceholder = unique.some((secret) => REDACTED.includes(secret));
  if (unique.length === 1 && !overlapsPlaceholder) {
    const single = unique[0]!;
    return (text: string) => (text ? text.replaceAll(single, REDACTED) : text);
  }
  // Single-pass longest-first alternation prevents a shorter secret from partially rewriting a
  // longer secret, and protects `<redacted>` itself so repeated redaction stays idempotent.
  const terms = overlapsPlaceholder && !seen.has(REDACTED) ? [...unique, REDACTED] : unique;
  terms.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(terms.map(escapeRegExp).join('|'), 'g');
  return (text: string) => (text ? text.replace(pattern, REDACTED) : text);
}

/** Longest character length among configured secrets (used to size rolling tail buffers). */
export function maxSecretLength(secrets: readonly string[]): number {
  let max = 0;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > max) max = secret.length;
  }
  return max;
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
