// How a found CLI is started without a shell: native programs directly, npm `.cmd` shims through
// the native binary they wrap or their JavaScript entry.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { NpmNativeBinarySpec } from './catalog.js';
import { isLaunchableFile } from './resolver.js';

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
  | { kind: 'native'; file: string; args: string[]; env?: Record<string, string>; pathPrepend?: string[] }
  | { kind: 'node-script'; file: string; args: string[]; entry: string; env?: Record<string, string>; pathPrepend?: string[] };

export type LaunchProblem = 'node-missing' | 'launcher-unsupported';

export type LaunchPlanResult = { ok: true; plan: LaunchPlan } | { ok: false; problem: LaunchProblem };

export interface LaunchPlanDeps {
  read?: ReadText;
  exists?: (path: string) => boolean;
  isDirectory?: (path: string) => boolean;
  realpath?: (path: string) => string;
  resolveNode?: () => string | null;
  npmEntry?: string;
  npmNative?: NpmNativeBinarySpec;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
}

function defaultIsDirectory(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function tryRealpath(filePath: string, resolveRealpath: (path: string) => string): string | null {
  try {
    return resolveRealpath(filePath);
  } catch {
    return null;
  }
}

function matchNpmPackageRoot(
  entryPath: string,
  spec: NpmNativeBinarySpec,
  isWinPath: boolean,
): string | null {
  const pathMod = isWinPath ? win32 : posix;
  const expected = [...spec.packageName.split('/'), ...spec.entrySubpath.split('/')].filter(Boolean);
  const actual = entryPath.split(/[\\/]+/).filter(Boolean);
  if (actual.length < expected.length) return null;
  const offset = actual.length - expected.length;
  for (let i = 0; i < expected.length; i++) {
    const a = isWinPath ? actual[offset + i]!.toLowerCase() : actual[offset + i]!;
    const b = isWinPath ? expected[i]!.toLowerCase() : expected[i]!;
    if (a !== b) return null;
  }
  const entryDepth = spec.entrySubpath.split('/').filter(Boolean).length;
  let root = entryPath;
  for (let i = 0; i < entryDepth; i++) root = pathMod.dirname(root);
  return root;
}

function collectVendorRoots(
  packageRoots: readonly string[],
  targetPackageName: string,
  isWinPath: boolean,
): string[] {
  const pathMod = isWinPath ? win32 : posix;
  const pkgParts = targetPackageName.split('/').filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (dir: string) => {
    const key = isWinPath ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(dir);
  };
  for (const root of packageRoots) {
    // 1. Nested under the main package (npm default for optionalDependencies).
    push(pathMod.join(root, 'node_modules', ...pkgParts, 'vendor'));
    // 2. Hoisted in ancestor `node_modules` (flat npm / pnpm / yarn).
    let cur = pathMod.dirname(root);
    while (true) {
      const base = pathMod.basename(cur);
      if ((isWinPath ? base.toLowerCase() : base) === 'node_modules') {
        push(pathMod.join(cur, ...pkgParts, 'vendor'));
      } else {
        push(pathMod.join(cur, 'node_modules', ...pkgParts, 'vendor'));
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    // 3. Embedded vendor fallback directly under the package root.
    push(pathMod.join(root, 'vendor'));
  }
  return out;
}

/**
 * Resolves a package's platform-native binary directly (e.g. `@openai/codex`'s Rust `codex.exe` /
 * `codex`), preserving the JS wrapper's required env vars and legacy helper `PATH` directory.
 */
export function resolveNpmNativePlan(
  entryPath: string,
  spec: NpmNativeBinarySpec,
  deps: LaunchPlanDeps = {},
): Extract<LaunchPlan, { kind: 'native' }> | null {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const target = spec.targets[`${platform}:${arch}`];
  if (!target) return null;

  const isWinPath = platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(entryPath) || entryPath.includes('\\');
  const pathMod = isWinPath ? win32 : posix;
  const candidateExists = deps.exists
    ? deps.exists
    : (filePath: string) => (platform !== 'win32' ? isLaunchableFile(filePath, platform) : existsSync(filePath));
  const isDirectory = deps.isDirectory ?? (deps.exists ? deps.exists : defaultIsDirectory);
  const resolveRealpath = deps.realpath ?? realpathSync;

  let packageRoot = matchNpmPackageRoot(entryPath, spec, isWinPath);
  if (!packageRoot) {
    const resolvedEntry = tryRealpath(entryPath, resolveRealpath);
    if (resolvedEntry && resolvedEntry !== entryPath) {
      packageRoot = matchNpmPackageRoot(resolvedEntry, spec, isWinPath);
    }
  }
  if (!packageRoot) return null;

  const realRoot = tryRealpath(packageRoot, resolveRealpath);
  const packageRoots = realRoot && realRoot !== packageRoot ? [packageRoot, realRoot] : [packageRoot];
  const managedPackageRoot = realRoot ?? packageRoot;

  for (const vendorRoot of collectVendorRoots(packageRoots, target.packageName, isWinPath)) {
    const archRoot = pathMod.join(vendorRoot, target.triple);
    for (const relBinary of target.binaryPaths) {
      const candidate = pathMod.join(archRoot, ...relBinary.split('/'));
      if (!candidateExists(candidate)) continue;
      let pathPrepend: string[] | undefined;
      if (target.legacyPathDir) {
        const legacyPath = pathMod.join(archRoot, ...target.legacyPathDir.split('/'));
        if (isDirectory(legacyPath)) pathPrepend = [legacyPath];
      }
      const env: Record<string, string> = { ...(spec.env ?? {}) };
      if (spec.packageRootEnv) env[spec.packageRootEnv] = managedPackageRoot;
      return {
        kind: 'native',
        file: candidate,
        args: [],
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(pathPrepend ? { pathPrepend } : {}),
      };
    }
  }
  return null;
}

/** Merges a launch plan's optional `env` and `pathPrepend` into a copy of `baseEnv`. */
export function applyLaunchPlanEnv(
  baseEnv: NodeJS.ProcessEnv,
  plan: Pick<LaunchPlan, 'env' | 'pathPrepend'>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!plan.env && !plan.pathPrepend?.length) return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (plan.env) {
    for (const [key, value] of Object.entries(plan.env)) {
      if (platform === 'win32') {
        for (const existing of Object.keys(next)) {
          if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete next[existing];
        }
      }
      next[key] = value;
    }
  }
  if (plan.pathPrepend?.length) {
    const delimiter = platform === 'win32' ? ';' : ':';
    const pathKey = platform === 'win32'
      ? (Object.keys(next).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH')
      : 'PATH';
    const current = next[pathKey] ?? '';
    const existingParts = current ? current.split(delimiter).filter(Boolean) : [];
    const seen = new Set(existingParts.map((part) => (platform === 'win32' ? part.toLowerCase() : part)));
    const prefix: string[] = [];
    for (const dir of plan.pathPrepend) {
      const normalized = platform === 'win32' ? dir.toLowerCase() : dir;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        prefix.push(dir);
      }
    }
    if (prefix.length > 0) next[pathKey] = [...prefix, ...existingParts].join(delimiter);
  }
  return next;
}

/**
 * The process to start for `binaryPath`. When `deps.npmNative` matches a platform binary (e.g.
 * `@openai/codex`), that native executable is started directly without Node; otherwise a `.cmd` /
 * `.bat` shim runs its JavaScript entry through Node or falls back to a packaged exe.
 */
export function launchPlanFor(
  binaryPath: string,
  nodePath: string | null,
  deps: LaunchPlanDeps = {},
): LaunchPlanResult {
  const exists = deps.exists ?? existsSync;
  const resolveNode = () => nodePath ?? deps.resolveNode?.() ?? null;
  if (!/\.(cmd|bat)$/iu.test(binaryPath)) {
    if (deps.npmNative) {
      const directNative = resolveNpmNativePlan(binaryPath, deps.npmNative, deps);
      if (directNative) return { ok: true, plan: directNative };
    }
    return { ok: true, plan: { kind: 'native', file: binaryPath, args: [] } };
  }
  const entry = npmShimEntry(binaryPath, deps.read);
  if (entry && exists(entry)) {
    if (deps.npmNative) {
      const directNative = resolveNpmNativePlan(entry, deps.npmNative, deps);
      if (directNative) return { ok: true, plan: directNative };
    }
    const resolvedNode = resolveNode();
    if (!resolvedNode) return { ok: false, problem: 'node-missing' };
    return { ok: true, plan: { kind: 'node-script', file: resolvedNode, args: [entry], entry } };
  }
  const native = npmShimExecutable(binaryPath, deps.read);
  if (native && exists(native)) return { ok: true, plan: { kind: 'native', file: native, args: [] } };
  if (deps.npmEntry) {
    const known = win32.join(win32.dirname(binaryPath), 'node_modules', ...deps.npmEntry.split('/'));
    if (exists(known)) {
      if (deps.npmNative) {
        const directNative = resolveNpmNativePlan(known, deps.npmNative, deps);
        if (directNative) return { ok: true, plan: directNative };
      }
      const resolvedNode = resolveNode();
      if (!resolvedNode) return { ok: false, problem: 'node-missing' };
      return { ok: true, plan: { kind: 'node-script', file: resolvedNode, args: [known], entry: known } };
    }
  }
  return { ok: false, problem: 'launcher-unsupported' };
}
