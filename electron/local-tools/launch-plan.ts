// How a found CLI is started without a shell: native programs directly, npm `.cmd` shims through
// the JavaScript entry or the native binary they wrap.
import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

// Both dp0 spellings (npm's `%dp0%\`, Pi's managed installer's `%~dp0`), as Orca's process-host
// windows-cmd-shim-resolution.ts reads them.
const DP0 = String.raw`(?:%~dp0|%dp0%)\\?`;
const SHIM_SCRIPT = new RegExp(`"${DP0}([^"%]+\\.(?:c|m)?js)"`, 'iu');
const SHIM_NATIVE = new RegExp(`"${DP0}(node_modules\\\\[^"%]+\\.exe)"`, 'iu');

type ReadText = (path: string) => string;
const readText: ReadText = (path) => readFileSync(path, 'utf8');

/** The JavaScript entry an npm `.cmd` shim runs, so it can be started with node and no shell. */
export function npmShimEntry(shimPath: string, read: ReadText = readText): string | null {
  let text: string;
  try {
    text = read(shimPath);
  } catch {
    return null;
  }
  const match = SHIM_SCRIPT.exec(text);
  return match ? win32.join(win32.dirname(shimPath), match[1]!) : null;
}

/** The native executable an npm `.cmd` shim runs (Claude Code ships `bin/claude.exe`), so it starts without a shell. */
export function npmShimExecutable(shimPath: string, read: ReadText = readText): string | null {
  let text: string;
  try {
    text = read(shimPath);
  } catch {
    return null;
  }
  // Only a package's own binary: shims also name `%dp0%\node.exe`, the interpreter for a JS entry.
  const match = SHIM_NATIVE.exec(text);
  return match ? win32.join(win32.dirname(shimPath), match[1]!) : null;
}

export type LaunchPlan =
  | { kind: 'native'; file: string; args: string[] }
  | { kind: 'node-script'; file: string; args: string[]; entry: string };

export type LaunchProblem = 'node-missing' | 'launcher-unsupported';

export type LaunchPlanResult = { ok: true; plan: LaunchPlan } | { ok: false; problem: LaunchProblem };

/**
 * The process to start for `binaryPath`. A `.cmd` / `.bat` shim's JavaScript entry wins (Codex,
 * Pi); a packaged native exe is the fallback (Claude Code). Anything else starts as itself.
 */
export function launchPlanFor(
  binaryPath: string,
  nodePath: string | null,
  deps: { read?: ReadText; exists?: (path: string) => boolean; npmEntry?: string } = {},
): LaunchPlanResult {
  if (!/\.(cmd|bat)$/iu.test(binaryPath)) return { ok: true, plan: { kind: 'native', file: binaryPath, args: [] } };
  const exists = deps.exists ?? existsSync;
  const entry = npmShimEntry(binaryPath, deps.read);
  if (entry && exists(entry)) {
    if (!nodePath) return { ok: false, problem: 'node-missing' };
    return { ok: true, plan: { kind: 'node-script', file: nodePath, args: [entry], entry } };
  }
  const native = npmShimExecutable(binaryPath, deps.read);
  if (native && exists(native)) return { ok: true, plan: { kind: 'native', file: native, args: [] } };
  if (deps.npmEntry) {
    const known = win32.join(win32.dirname(binaryPath), 'node_modules', ...deps.npmEntry.split('/'));
    if (exists(known)) {
      if (!nodePath) return { ok: false, problem: 'node-missing' };
      return { ok: true, plan: { kind: 'node-script', file: nodePath, args: [known], entry: known } };
    }
  }
  return { ok: false, problem: 'launcher-unsupported' };
}
