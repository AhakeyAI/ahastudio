// The environment for programs AhaStudio starts on the person's behalf outside a session: checks
// and the login terminal. Nothing that belongs to the app (hook endpoints, orchestration tokens,
// Electron switches) reaches them.

const APP_PREFIXES = ['AHA_', 'VIBE_MEET_', 'ELECTRON_', 'VITE_'];
const APP_KEYS = new Set(['NODE_OPTIONS', 'NODE_CHANNEL_FD', 'NODE_UNIQUE_ID']);

export function isAppEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return APP_KEYS.has(upper) || APP_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** A copy of `base` without app-owned variables, with `path` as PATH (spelling of the key kept). */
export function cleanToolEnv(base: NodeJS.ProcessEnv, path: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let pathKey = 'PATH';
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || isAppEnvKey(key)) continue;
    if (key.toUpperCase() === 'PATH') {
      pathKey = key;
      continue;
    }
    env[key] = value;
  }
  env[pathKey] = path;
  return { ...env, ...extra };
}
