import type { AgentProvider, ContextUsageSample, SessionContextUsage } from './agent-session-driver.js';

/**
 * Known context windows (tokens), most specific pattern first. Matched case-insensitively against
 * the model id with any `provider/` routing prefix removed, so OpenCode / Pi ids such as
 * `anthropic/claude-sonnet-4-5` resolve the same way as the bare id.
 */
const MODEL_CONTEXT_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  // Claude: the `[1m]` / `-1m` variants opt into the 1M window; everything else is 200K.
  [/claude.*(?:\[1m\]|-1m\b)|(?:sonnet|opus).*\[1m\]/u, 1_000_000],
  [/claude|^(?:sonnet|opus|haiku)(?:$|[-@\s])/u, 200_000],
  // OpenAI / Codex.
  [/gpt-4\.1/u, 1_047_576],
  [/gpt-4o|gpt-4-turbo/u, 128_000],
  [/codex-mini|^o[134](?:$|-)/u, 200_000],
  [/gpt-5|codex/u, 272_000],
  [/gpt-oss/u, 131_072],
  // Gemini / Antigravity.
  [/gemini-1\.5-pro/u, 2_097_152],
  [/gemini/u, 1_048_576],
  // Grok.
  [/grok-4(?:\.\d+)?-fast|grok-4-1-fast/u, 2_000_000],
  [/grok-code|grok-4/u, 256_000],
  [/grok-3|grok-2/u, 131_072],
  // Common OpenCode / Pi routed models.
  [/qwen3-coder/u, 262_144],
  [/kimi-k2/u, 262_144],
  [/deepseek/u, 128_000],
  [/glm-4\.[56]/u, 200_000],
];

/** The model's context window in tokens, or null when the model is unknown (never guessed). */
export function resolveModelContextWindow(_provider: AgentProvider | string | null | undefined, model: string | null | undefined): number | null {
  if (typeof model !== 'string') return null;
  const id = model.trim().toLowerCase();
  if (!id) return null;
  const bare = id.slice(id.lastIndexOf('/') + 1);
  for (const [pattern, window] of MODEL_CONTEXT_WINDOWS) {
    if (pattern.test(bare)) return window;
  }
  return null;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Tokens the latest model call holds in its window, from one call's usage (never a cumulative
 * total). Accepts the camelCase shape the drivers normalize to (`totalTokens`, `inputTokens`,
 * `outputTokens`; Codex counts cached input inside `inputTokens`) and Pi's raw `input` / `output`
 * / `cacheRead` / `cacheWrite`.
 */
export function contextOccupancy(usage: Record<string, unknown> | null | undefined): number {
  if (!usage || typeof usage !== 'object') return 0;
  const total = count(usage.totalTokens);
  if (total > 0) return total;
  const camel = count(usage.inputTokens) + count(usage.outputTokens);
  if (camel > 0) return camel;
  return count(usage.input) + count(usage.cacheRead) + count(usage.cacheWrite) + count(usage.output);
}

/**
 * Normalized context-window occupancy. Null when the window is unknown (neither reported nor in
 * the model table) or nothing was used, so threshold checks never fire on a guess.
 */
export function computeContextUsage(input: {
  provider: AgentProvider | string | null | undefined;
  model: string | null | undefined;
  usage: Record<string, unknown> | null | undefined;
  providerContextWindow?: number | null;
  now?: () => number;
}): SessionContextUsage | null {
  const usedTokens = contextOccupancy(input.usage);
  if (!(usedTokens > 0)) return null;
  const reported = count(input.providerContextWindow);
  const contextWindow = reported > 0 ? reported : resolveModelContextWindow(input.provider, input.model);
  if (!contextWindow || !(contextWindow > 0)) return null;
  const ratio = Math.min(1, Math.max(0, usedTokens / contextWindow));
  if (!Number.isFinite(ratio)) return null;
  return {
    usedTokens: Math.round(usedTokens), contextWindow: Math.round(contextWindow), ratio,
    updatedAt: new Date((input.now ?? Date.now)()).toISOString(),
    source: reported > 0 ? 'provider' : 'model-table',
  };
}

/** Folds one driver sample into a session's watermark (null when the sample cannot be measured). */
export function contextUsageFromSample(
  provider: AgentProvider | string, model: string | null | undefined, sample: ContextUsageSample, now?: () => number,
): SessionContextUsage | null {
  return computeContextUsage({ provider, model: sample.model ?? model, usage: sample.usage, providerContextWindow: sample.contextWindow ?? null, now });
}
