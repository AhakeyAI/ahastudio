/**
 * Classifies a failed sub-agent turn from what the CLI reported. Only the driver's own `stopReason`
 * and `error` are read (never the agent's prose), so an agent writing about rate limits is not
 * mistaken for one that hit them.
 */
export type TurnFailureKind = 'usage-limit' | 'other';

export interface TurnFailure {
  kind: TurnFailureKind;
  /** How long the CLI asked to wait, when it said so. */
  retryAfterMs: number | null;
}

export const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const MIN_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 6 * 60 * 60_000;

const USAGE_LIMIT = /usage[ _-]?limit|rate[ _-]?limit|too many requests|\b429\b|quota|limit (?:reached|exceeded)|out of credits|insufficient credits|exhausted your capacity|prepaid balance is insufficient|overloaded|限额|额度|请求过于频繁/i;
const WAIT = /(?:try again|retry|retry[- ]after|resets?|available(?: again)?|wait)\D{0,24}?((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i;
const UNIT_MS: Array<[RegExp, number]> = [
  [/^d/i, 24 * 60 * 60_000], [/^h/i, 60 * 60_000], [/^m/i, 60_000], [/^s/i, 1_000],
];

function waitMs(text: string): number | null {
  const match = WAIT.exec(text);
  if (!match) return null;
  let total = 0;
  for (const part of match[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const unit = UNIT_MS.find(([re]) => re.test(part[2]!));
    if (unit) total += Number(part[1]) * unit[1];
  }
  return total > 0 ? total : null;
}

/** Null for a turn that completed or was interrupted on purpose. */
export function classifyTurnFailure(result: { stopReason: string; error: string | null }): TurnFailure | null {
  if (result.stopReason === 'interrupted') return null;
  if (result.stopReason === 'completed' && !result.error) return null;
  const text = `${result.stopReason}\n${result.error ?? ''}`;
  if (!USAGE_LIMIT.test(text)) return { kind: 'other', retryAfterMs: null };
  return { kind: 'usage-limit', retryAfterMs: waitMs(text) };
}

/** How long a CLI stays out of new turns after a usage limit. */
export function usageLimitCooldownMs(failure: TurnFailure): number {
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, failure.retryAfterMs ?? DEFAULT_USAGE_LIMIT_COOLDOWN_MS));
}
