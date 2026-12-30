// `--sandbox`: the eval starts CLIs with every permission granted, so this keeps one away from the machine. A program
// of the CLI's name goes first on PATH and runs the real one in bubblewrap (`sandbox-exec.mjs`), with
//   - files: system programs, the thread's own folder and a throwaway home holding only the CLI's sign-in;
//   - environment: nothing inherited;
//   - network: its own, with the thread's stand-in host and the model service's names as the only ways out.
// The sign-in itself stays readable to the CLI, which needs it. Linux only.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { agentMcpServerPath, resolveBinaryFromPath } from './dist.mjs';

/** What each CLI needs: files of its sign-in, relative to the home folder, and the hosts it talks to (port 443). */
const CLIS = {
  agy: {
    // The empty session file tells agy that the unified token is the one to use.
    signIn: ['.gemini/antigravity-unified-session', '.gemini/antigravity-cli/antigravity-oauth-token-unified', '.gemini/antigravity-cli/installation_id', '.gemini/antigravity-cli/cache/onboarding.json'],
    hosts: ['oauth2.googleapis.com', 'www.googleapis.com', 'cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'antigravity.google', 'antigravity-unleash.goog'],
    // agy reads its sign-in from a file only after asking a D-Bus keyring in vain, and without an address it does not ask.
    env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent' },
  },
};
export const SANDBOXED_AGENTS = Object.keys(CLIS);

export function openSandbox(cli, { binary = resolveBinaryFromPath(cli), home = homedir(), hosts = CLIS[cli]?.hosts } = {}) {
  if (!CLIS[cli]) throw new Error(`--sandbox works with ${SANDBOXED_AGENTS.join(', ')} so far, not ${cli}`);
  if (!binary) throw new Error(`${cli} is not on PATH`);
  const probe = process.platform === 'linux' ? spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { encoding: 'utf8' }) : null;
  if (probe?.status !== 0) throw new Error(`--sandbox needs a working bubblewrap (bwrap) on Linux${probe?.stderr ? `: ${probe.stderr.trim()}` : ''}`);

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-box-')));
  for (const dir of ['bin', 'homes', 'ports', 's']) mkdirSync(join(root, dir));
  const config = join(root, 'config.json');
  const refused = join(root, 'refused.log');
  writeFileSync(config, JSON.stringify({ root, refused, binary: realpathSync(binary), home, signIn: CLIS[cli].signIn, hosts, env: CLIS[cli].env, mcpServer: agentMcpServerPath, node: realpathSync(process.execPath) }));
  const shim = join(root, 'bin', cli);
  writeFileSync(shim, `#!/usr/bin/env node\nimport(${JSON.stringify(new URL('./sandbox-exec.mjs', import.meta.url).href)}).then((box) => box.runInSandbox(${JSON.stringify(config)}));\n`);
  chmodSync(shim, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(root, 'bin')}${delimiter}${path}`;

  const close = () => {
    process.off('exit', close);
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  };
  process.on('exit', close);
  if (resolveBinaryFromPath(cli) !== shim) {
    close();
    throw new Error(`the sandboxed ${cli} is not the one that would start; is a path set for it in AhaStudio's settings?`);
  }
  return {
    shim, refused, close,
    /** The one local port a CLI working in this thread's folder may reach. */
    allowHost: (threadDir, url) => writeFileSync(join(root, 'ports', basename(threadDir)), new URL(url).port),
  };
}
