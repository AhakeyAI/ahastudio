// The environment for programs AhaStudio starts on the person's behalf outside a session: checks
// and the login terminal. Nothing that belongs to the app (hook endpoints, orchestration tokens,
// Electron switches) reaches them.

import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const APP_PREFIXES = ['AHA_', 'VIBE_MEET_', 'ELECTRON_', 'VITE_'];
const APP_KEYS = new Set(['NODE_OPTIONS', 'NODE_CHANNEL_FD', 'NODE_UNIQUE_ID']);

export function isAppEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return APP_KEYS.has(upper) || APP_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** A copy of `base` without app-owned variables, with `path` as PATH (spelling of the key kept). */
export function cleanToolEnv(base: NodeJS.ProcessEnv, path: string, extra: Record<string, string> = {}, probe = true): NodeJS.ProcessEnv {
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
  const merged = { ...env };
  for (const [key, value] of Object.entries(extra)) if (!isAppEnvKey(key) && key.toUpperCase() !== 'PATH') merged[key] = value;
  if (!probe) return merged;
  const offline = { MISE_OFFLINE: '1', MISE_AUTO_INSTALL: '0', AQUA_DISABLE_LAZY_INSTALL: 'true',
    COREPACK_ENABLE_NETWORK: '0', NPM_CONFIG_OFFLINE: 'true' };
  for (const key of Object.keys(merged)) if (Object.hasOwn(offline, key.toUpperCase())) delete merged[key];
  return { ...merged, ...offline };
}

export function catalogEnvironment(directory: string, path: string, overlay: Record<string, string>) {
  const env = cleanToolEnv(process.env, path, overlay);
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|npm_package_|npm_lifecycle_|npm_config_local_prefix|INIT_CWD$|PROJECT_CWD$|OLDPWD$|PWD$|BASH_ENV$|ENV$|LD_|DYLD_)/i.test(key)) delete env[key];
  }
  return { ...env, PWD: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
    NO_COLOR: '1', CI: '1', DISABLE_AUTOUPDATER: '1', GROK_DISABLE_AUTOUPDATER: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_AUTO_INSTALL: '1',
    QWEN_CODE_MODELS_DEV_REFRESH: 'off', DISABLE_TELEMETRY: '1' };
}

// macOS probes that must retain an account location may read it, never update it.
// Pass path parameters as argv data, never interpolate a path into a sandbox expression.
export function protectCatalogHome(file: string, args: string[], directory: string, env: NodeJS.ProcessEnv, protectedHome?: string) {
  if (process.platform !== 'darwin') return { file, args };
  const homes = new Set<string>();
  for (const root of [protectedHome, process.env.HOME, env.HOME, env.CODEX_HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME]) {
    if (!root || !isAbsolute(root)) continue;
    let path = root;
    try { path = realpathSync.native(root); } catch { /* protect a path that has not been created */ }
    if (path !== directory && !path.startsWith(directory + '/')) homes.add(path);
  }
  if (!homes.size) return { file, args };
  const params: string[] = [];
  const denied = [...homes].map((root, i) => {
    params.push('-D', 'ROOT' + i + '=' + root);
    return '(subpath (param "ROOT' + i + '"))';
  });
  const policy = '(version 1)(allow default)(deny file-write* ' + denied.join(' ') +
    ')(allow file-write* (subpath (param "WORK")) (literal "/dev/null"))';
  return { file: '/usr/bin/sandbox-exec', args: [...params, '-D', 'WORK=' + directory, '-p', policy, file, ...args] };
}
