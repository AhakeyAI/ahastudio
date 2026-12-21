// Isolated process environment for every Electron launch and test-side git command: a temp HOME,
// a minimal PATH, no credentials, no developer-config variables, and the hidden-window switch.

import { mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const DROP_EXACT = new Set([
  'ELECTRON_RUN_AS_NODE', 'VITE_DEV_SERVER_URL', 'NODE_OPTIONS', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'GROK_HOME', 'GH_TOKEN', 'GITHUB_TOKEN', 'GOOGLE_API_KEY',
]);
const DROP_PREFIXES = ['NPM_', 'ANTHROPIC_', 'OPENAI_', 'GEMINI_', 'XAI_'];

/** Directory of the git executable resolvable on the developer machine's own PATH. */
export function resolveGitDir() {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['git'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0].trim();
    if (out) return join(out, '..');
  } catch { /* git missing: the git specs fail with a clear error */ }
  return null;
}

export function buildIsolatedEnv(root, { gitDir } = {}) {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (DROP_EXACT.has(upper)) continue;
    if (DROP_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    // PATH is rebuilt below, never inherited; PATHEXT stays (PowerShell / cmd resolution needs it).
    if (upper === 'PATH') continue;
    env[key] = value;
  }
  env.HOME = home;
  if (process.platform === 'win32') {
    env.USERPROFILE = home;
    env.APPDATA = join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
    mkdirSync(env.APPDATA, { recursive: true });
    mkdirSync(env.LOCALAPPDATA, { recursive: true });
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const parts = [
      join(systemRoot, 'System32'),
      systemRoot,
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    ];
    if (gitDir) parts.push(gitDir);
    env.Path = parts.join(';');
  } else {
    env.XDG_CONFIG_HOME = join(home, '.config');
    env.XDG_DATA_HOME = join(home, '.local', 'share');
    env.XDG_STATE_HOME = join(home, '.local', 'state');
    env.XDG_CACHE_HOME = join(home, '.cache');
    const parts = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    if (gitDir && !parts.includes(gitDir)) parts.push(gitDir);
    env.PATH = parts.join(delimiter);
  }
  env.AHA_E2E_HIDE_WINDOW = '1';
  return env;
}
