/**
 * Review policy resolution (red line 15). The person picks `auto` (the default), or pins
 * `strict` / `coordinator`. `auto` lets the Coordinator decide only where host verification can
 * back a skipped review: a repository with at least one required verification command.
 * The services still require a passed verification of the exact snapshot under the current
 * configuration hash before an unreviewed L1/L2 change merges.
 */
export type ReviewPolicySetting = 'auto' | 'strict' | 'coordinator';
export type EffectiveReviewPolicy = 'strict' | 'coordinator';

export function normalizeReviewPolicySetting(raw: unknown, pinned?: unknown): ReviewPolicySetting {
  if (raw === 'coordinator') return 'coordinator';
  // A plain saved `strict` predates `auto` and was the old default, so only an explicit pin keeps it.
  if (raw === 'strict' && pinned === true) return 'strict';
  return 'auto';
}

export function resolveReviewPolicy(setting: ReviewPolicySetting | undefined, verificationConfigured: boolean): EffectiveReviewPolicy {
  if (setting === 'strict' || setting === 'coordinator') return setting;
  return verificationConfigured ? 'coordinator' : 'strict';
}

export function describeReviewPolicy(setting: ReviewPolicySetting, effective: EffectiveReviewPolicy): string {
  return setting === 'auto' ? `${effective} (auto)` : effective;
}
