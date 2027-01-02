import { createHash } from 'node:crypto';
import { cleanToolEnv } from './clean-env.js';

// A stamp is only a cache key. Neither paths nor environment values are persisted separately.
export function catalogStamp(programId: string | undefined, version: string | null | undefined,
    path: string, overlay: Record<string, string>, base: NodeJS.ProcessEnv = process.env,
    identity: (string | undefined)[] = []) {
  if (!programId || !version) return;
  const env = cleanToolEnv(base, path, overlay);
  const inputs = Object.keys(env).filter(k => !/^(?:PWD|OLDPWD|SHLVL|_|TMPDIR|TMP|TEMP|TERM_SESSION_ID|INIT_CWD|PROJECT_CWD|ENV|BASH_ENV|GIT_.*|LD_.*|DYLD_.*|npm_package_.*|npm_lifecycle_.*|npm_config_local_prefix)$/i.test(k))
    .sort().map(key => [key, env[key]]);
  return createHash('sha256').update(JSON.stringify([programId, version, inputs, ...identity.filter(Boolean)])).digest('hex');
}
