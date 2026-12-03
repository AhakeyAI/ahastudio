import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { OrchestrationVerificationPolicy } from './orchestration-types.js';

/**
 * Host verification settings for one repository (red line 13). They live only in the app's own
 * settings, which a person edits in the UI; nothing is read from files inside the repository,
 * because a Worker can rewrite any of them (e.g. turn `verify` into `exit 0`).
 */
export interface VerificationCommandConfig {
  name: string;
  command: string;
  timeoutMs: number;
  /** A failing optional command is recorded but does not fail the verification. */
  required: boolean;
}

export interface VerificationRepoConfig {
  policy: OrchestrationVerificationPolicy;
  commands: VerificationCommandConfig[];
  /**
   * Repository-relative POSIX paths of ignored, untracked local files (e.g. `.env.local`) copied
   * from the main checkout into the bare verification worktree.
   */
  copyIgnored: string[];
}

export const VERIFICATION_LIMITS = {
  commands: 10,
  nameChars: 64,
  commandChars: 2_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 2 * 60 * 60_000,
  defaultTimeoutMs: 10 * 60_000,
  copyIgnored: 20,
  pathChars: 256,
} as const;

/** Stable settings key for a repository root: absolute, forward slashes, case-folded on Windows. */
export function verificationRepoKey(repoRootPath: string): string {
  const absolute = resolve(repoRootPath).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** A safe repository-relative POSIX path, or null. */
export function normalizeRelativePosixPath(raw: string): string | null {
  const path = raw.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!path || path.length > VERIFICATION_LIMITS.pathChars || path.includes('\0') || path.startsWith('/') ||
      /^[a-zA-Z]:/.test(path) || path.endsWith('/')) return null;
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return null;
  return parts.join('/');
}

export function parseVerificationRepoConfig(raw: unknown):
  | { ok: true; config: VerificationRepoConfig }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'verification config must be an object' };
  const obj = raw as Record<string, unknown>;
  const policy = obj.policy ?? 'off';
  if (policy !== 'required' && policy !== 'advisory' && policy !== 'off') return { ok: false, error: 'invalid verification policy' };
  const rawCommands = obj.commands ?? [];
  if (!Array.isArray(rawCommands) || rawCommands.length > VERIFICATION_LIMITS.commands) {
    return { ok: false, error: `verification commands must be a list of at most ${VERIFICATION_LIMITS.commands}` };
  }
  const commands: VerificationCommandConfig[] = [];
  const names = new Set<string>();
  for (const [index, entry] of rawCommands.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, error: `verification command ${index + 1} must be an object` };
    const item = entry as Record<string, unknown>;
    const command = typeof item.command === 'string' ? item.command.trim() : '';
    if (!command || command.length > VERIFICATION_LIMITS.commandChars || command.includes('\0')) {
      return { ok: false, error: `verification command ${index + 1} is empty or too long` };
    }
    const name = (typeof item.name === 'string' && item.name.trim() ? item.name : command)
      .replace(/[\r\n]+/g, ' ').trim().slice(0, VERIFICATION_LIMITS.nameChars);
    if (names.has(name)) return { ok: false, error: `duplicate verification command name: ${name}` };
    names.add(name);
    const timeoutMs = item.timeoutMs === undefined ? VERIFICATION_LIMITS.defaultTimeoutMs : item.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) ||
        timeoutMs < VERIFICATION_LIMITS.minTimeoutMs || timeoutMs > VERIFICATION_LIMITS.maxTimeoutMs) {
      return { ok: false, error: `verification command ${name}: timeoutMs must be ${VERIFICATION_LIMITS.minTimeoutMs}..${VERIFICATION_LIMITS.maxTimeoutMs}` };
    }
    if (item.required !== undefined && typeof item.required !== 'boolean') return { ok: false, error: `verification command ${name}: required must be a boolean` };
    commands.push({ name, command, timeoutMs, required: item.required !== false });
  }
  const rawCopy = obj.copyIgnored ?? [];
  if (!Array.isArray(rawCopy) || rawCopy.length > VERIFICATION_LIMITS.copyIgnored) {
    return { ok: false, error: `copyIgnored must be a list of at most ${VERIFICATION_LIMITS.copyIgnored}` };
  }
  const copyIgnored: string[] = [];
  for (const entry of rawCopy) {
    const path = typeof entry === 'string' ? normalizeRelativePosixPath(entry) : null;
    if (!path) return { ok: false, error: `invalid copyIgnored path: ${String(entry)}` };
    if (!copyIgnored.includes(path)) copyIgnored.push(path);
  }
  // A record that only ran optional commands would always pass, so it could never prove anything
  // (and under policy off it could still back a red line 15 review skip).
  if ((policy !== 'off' || commands.length > 0) && !commands.some((c) => c.required)) {
    return { ok: false, error: 'verification needs at least one required command' };
  }
  return { ok: true, config: { policy, commands, copyIgnored } };
}

/** Hash of everything that decides what a verification ran; any change invalidates old records. */
export function verificationConfigHash(config: VerificationRepoConfig): string {
  const canonical = JSON.stringify({
    policy: config.policy,
    commands: config.commands.map(({ name, command, timeoutMs, required }) => ({ name, command, timeoutMs, required })),
    copyIgnored: config.copyIgnored,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Normalizes persisted settings, dropping entries a newer or hand-edited file made invalid. */
export function normalizeVerificationSettings(raw: unknown): Record<string, VerificationRepoConfig> {
  const out: Record<string, VerificationRepoConfig> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim() || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const parsed = parseVerificationRepoConfig(value);
    if (parsed.ok) out[verificationRepoKey(key)] = parsed.config;
  }
  return out;
}
