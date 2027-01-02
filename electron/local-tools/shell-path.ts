import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename } from 'node:path';
import { cleanToolEnv } from './clean-env.js';
import { runProbe } from './probe.js';

const trusted = /^\/(?:bin|usr\/bin|(?:opt\/homebrew|usr\/local)\/bin)\/(zsh|bash|fish)$/;
const cellar = /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/(zsh|bash|fish)\/[^/]+\/bin\/\1$/;

export async function loginShellPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
    allowed: (file: string) => boolean, probe = runProbe): Promise<string[]> {
  if ((platform !== 'darwin' && platform !== 'linux') || env.AHA_SHELL_HYDRATING === '1') return [];
  try {
    const file = env.SHELL || userInfo().shell;
    if (!file || !trusted.test(file) || !allowed(file)) return [];
    const real = realpathSync.native(file);
    if ((!trusted.test(real) && !cellar.test(real)) || basename(file) !== basename(real)) return [];
    const marker = '__AHA_' + randomUUID() + '__';
    // A login bash reads its profile but, unlike zsh, not necessarily its interactive rc.
    const init = file.endsWith('/bash') ? '[ ! -r "$HOME/.bashrc" ] || . "$HOME/.bashrc"; ' : '';
    const command = init + 'printf "\\n' + marker + '%s' + marker + '\\n" "$PATH"';
    const path = (env.PATH ?? '/usr/bin:/bin').split(':').filter(dir => dir && allowed(dir) && allowed(dir + '/.path')).join(':');
    const clean = cleanToolEnv(env, path);
    for (const key of ['BASH_ENV', 'ENV', 'ZDOTDIR', 'OLDPWD', 'CDPATH', 'HISTFILE']) delete clean[key];
    const result = await probe({ file, args: ['-ilc', command] }, {
      cwd: env.HOME || '/', timeoutMs: 3500, maxBytes: 64 * 1024,
      env: { ...clean, AHA_SHELL_HYDRATING: '1', HISTFILE: '/dev/null', DISABLE_AUTO_UPDATE: 'true' },
    });
    if (result.exitCode !== 0 || result.timedOut || result.overflow || result.canceled || result.spawnError) return [];
    const parts = result.stdout.split(marker);
    if (parts.length !== 3 || /[\r\n\0]/.test(parts[1])) return [];
    return [...new Set(parts[1].split(':'))].slice(0, 256)
      .filter(dir => dir.startsWith('/') && allowed(dir) && allowed(dir + '/.path'));
  } catch { return []; }
}

// The desktop host has one shell environment. Never re-run user startup files on a rescan.
let hydration: Promise<string[]> | undefined;
export function hydrateShellPath(...args: Parameters<typeof loginShellPath>) {
  return hydration ??= loginShellPath(...args);
}
