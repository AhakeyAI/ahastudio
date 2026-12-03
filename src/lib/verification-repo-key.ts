/**
 * Renderer mirror of `verificationRepoKey` (electron/orchestration/verification-config.ts): forward
 * slashes, no trailing slash, case-folded for Windows paths (drive letter or UNC), which is how the
 * main process keys saved settings.
 */
export function normalizeVerificationRepoInput(input: string): string {
  const path = input.trim().replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
  return /^[a-zA-Z]:\//.test(path) || /^[a-zA-Z]:$/.test(path) || path.startsWith('//') ? path.toLowerCase() : path;
}

/** The saved settings key the typed repository path refers to, if any. */
export function findVerificationRepoKey(input: string, keys: readonly string[]): string | null {
  const wanted = normalizeVerificationRepoInput(input);
  if (!wanted) return null;
  return keys.find((key) => key === wanted || normalizeVerificationRepoInput(key) === wanted) ?? null;
}
