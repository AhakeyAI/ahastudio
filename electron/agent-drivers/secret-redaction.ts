import type { WorkerTimelineEvent } from '../orchestration/worker-timeline.js';

/** Replaces every credential the driver was launched with; tokens are long hex, so plain matching is exact. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const ordered = secrets.length > 1
    ? [...secrets].sort((a, b) => b.length - a.length)
    : secrets;
  for (const secret of ordered) if (secret) text = text.replaceAll(secret, '<redacted>');
  return text;
}

/** Redacts every string inside a timeline event before it leaves the driver. */
export function redactTimelineEvent(event: WorkerTimelineEvent, secrets: readonly string[]): WorkerTimelineEvent {
  if (!secrets.some(Boolean)) return event;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return redactSecrets(value, secrets);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
    }
    return value;
  };
  return walk(event) as WorkerTimelineEvent;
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
