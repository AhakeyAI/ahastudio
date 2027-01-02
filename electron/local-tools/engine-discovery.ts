// Room engines are usable only after their exact shell-free launch plan passes --version.
// Authentication is deliberately separate: signing out must not switch installations.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { LOCAL_TOOLS } from './catalog.js';
import { CLI_ADAPTERS, parseVersion } from './cli-adapters.js';
import { programKey, type VersionCheck } from './cli-checks.js';
import { cleanToolEnv } from './clean-env.js';
import { launchPlanFor } from './launch-plan.js';
import { runProbe } from './probe.js';
import { augmentedPathFor, commandCandidates, isLaunchableFile, type FoundCommand, type SearchContext } from './resolver.js';
import type { LocalToolStatus } from './service.js';

export const ROOM_CLI_IDS = ['codex', 'claude', 'pi', 'opencode'] as const;
export type RoomCli = typeof ROOM_CLI_IDS[number];
export const isRoomCli = (id: string): id is RoomCli => ROOM_CLI_IDS.some(cli => cli === id);

export function validMemory(id: RoomCli, value: unknown, platform: NodeJS.Platform): value is FoundCommand {
  const entry = value as Partial<FoundCommand> | null;
  if (!entry || typeof entry.path !== 'string' || !['path', 'known-location'].includes(entry.foundBy ?? '')) return false;
  return platform === 'win32'
    ? /^[A-Z]:\\/i.test(entry.path) && /\.(exe|bat|cmd|com)$/i.test(entry.path) && win32.parse(entry.path).name.toLowerCase() === id
    : posix.isAbsolute(entry.path) && posix.basename(entry.path) === id;
}

/** Exclude registered folders (including non-Git projects), the launch directory, local
 * npm bins and paths through symlinks. Never enumerate or descend into a project. */
export function projectFilter(platform: NodeJS.Platform, roots: readonly string[], home: string) {
  const path = platform === 'win32' ? win32 : posix;
  const key = (file: string) => platform === 'win32' || platform === 'darwin'
    ? path.normalize(file).toLowerCase() : path.normalize(file);
  const real = (file: string) => {
    try { return realpathSync.native(file); } catch { return file; }
  };
  const cwd = process.cwd();
  const excluded = new Set([...roots, ...(key(cwd) !== key(home) && cwd !== path.parse(cwd).root ? [cwd] : [])]
    .filter(dir => path.isAbsolute(dir)).flatMap(dir => [key(dir), key(real(dir))]));
  function inside(file: string) {
    const normalized = key(file);
    for (const root of excluded) {
      const rel = path.relative(root, normalized);
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) return true;
    }
    return /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i.test(normalized);
  }
  return (file: string) => {
    if (!path.isAbsolute(file) || (platform === 'win32' && !/^[A-Z]:[\\/]/i.test(file)) || inside(file)) return false;
    const target = real(file);
    if (inside(target) || (key(target) !== key(home) && existsSync(path.join(target, '.git')))) return false;
    // A PATH entry may point into a checkout that has not been opened in this Profile.
    for (const start of new Set([file, target])) {
      let parent = path.dirname(start);
      while (parent !== path.dirname(parent) && key(parent) !== key(home)) {
        if (parent === '/opt/homebrew' || parent === '/usr/local') break;
        if (existsSync(path.join(parent, '.git'))) return false;
        parent = path.dirname(parent);
      }
    }
    return true;
  };
}

interface DiscoveryOptions {
  ctx: SearchContext;
  chosen: string | null;
  remembered?: FoundCommand;
  node: string | null;
  allowed: (path: string) => boolean;
  signal: AbortSignal;
  now: () => number;
}

export async function discoverEngine(id: RoomCli, options: DiscoveryOptions): Promise<LocalToolStatus> {
  const { ctx, chosen, remembered, node, allowed, signal, now } = options;
  const spec = LOCAL_TOOLS[id];
  const base: LocalToolStatus = {
    id, label: spec.label, command: spec.command, kind: 'cli', checkedAt: now(),
    path: null, launch: null, source: chosen ? 'chosen' : 'auto', chosenPath: chosen,
    foundBy: null, problem: 'not-found', problemText: '未检测到 ' + spec.label + '，请手选程序路径或复检。',
  };
  const candidates = chosen ? [{ path: chosen, foundBy: 'chosen' as const }]
    : [...(remembered ? [remembered] : []), ...commandCandidates(id, ctx)];
  const seen = new Set<string>();
  let failure: LocalToolStatus | undefined;
  const deadline = Date.now() + 15_000;
  let retriedReplacement = false;
  for (let index = 0; index < candidates.length; index++) {
    if (signal.aborted) break;
    const { path, foundBy } = candidates[index]!;
    const key = ctx.platform === 'win32' ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    const fail = (reason: string) => {
      failure ??= { ...base, foundBy, attemptedPath: path, problem: 'program-invalid',
        problemText: reason + (chosen ? '请重新选择或恢复自动查找。' : '请重新选择或复检。') };
    };
    if (!isLaunchableFile(path, ctx.platform)) {
      if (chosen) return { ...base, problem: 'chosen-missing', problemText: '你选择的程序已不存在或不能启动，请重新选择或恢复自动查找。' };
      try { lstatSync(path); } catch (error) {
        if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      }
      if (allowed(path)) fail('程序没有执行权限或文件已损坏。');
      continue;
    }
    if (!chosen && !allowed(path)) continue;
    const plan = launchPlanFor(path, node, spec.npmEntry ? { npmEntry: spec.npmEntry } : {});
    if (!plan.ok) {
      fail(plan.problem === 'node-missing' ? '启动此程序需要 Node.js。' : '无法解析启动脚本。');
      continue;
    }
    const { file, args } = plan.plan;
    if (!chosen && file !== path && ![file, ...args].every(allowed)) continue;
    const status = { ...base, path, foundBy, launch: { file, args }, problem: null, problemText: null };
    const stamp = programKey(status);
    const { version, probeEnv } = CLI_ADAPTERS[id];
    const start = now();
    const attempt = (timeoutMs: number) => runProbe({ file, args: [...args, ...version.args] }, {
      cwd: ctx.env.HOME || ctx.env.USERPROFILE || homedir(),
      timeoutMs: Math.max(1, Math.min(timeoutMs, deadline - Date.now())), signal,
      env: cleanToolEnv(ctx.env, augmentedPathFor(ctx), { NO_COLOR: '1', ...probeEnv }),
    });
    if (Date.now() >= deadline) break;
    let probe = await attempt(version.timeoutMs);
    if (probe.timedOut && !signal.aborted && Date.now() < deadline && stamp === programKey(status)) {
      probe = await attempt(version.timeoutMs * 2);
    }
    if (signal.aborted) break;
    const changed = stamp !== programKey(status);
    // Overlapping scans may share this probe. Give a replacement one fresh
    // resolution (including project guards and shim parsing) within the same deadline.
    if (changed && !retriedReplacement && Date.now() < deadline) {
      retriedReplacement = true;
      seen.delete(key);
      index--;
      continue;
    }
    const result = parseVersion(probe);
    if (!result.version || !stamp || changed) {
      fail(result.issue === 'not-started' ? '无法启动此程序。' : result.detail ?? '校验时程序已更改。');
      continue;
    }
    const checkedAt = now();
    const verifiedVersion: VersionCheck = { ...result, phase: 'done', checkedAt, durationMs: checkedAt - start,
      command: [id, ...version.args].join(' ') };
    return { ...status, checkedAt, verifiedVersion, programId: stamp };
  }
  return failure ?? base;
}
