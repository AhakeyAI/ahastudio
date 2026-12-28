import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

// The job owns the child CLI and its MCP/command descendants. Windows closes the job on
// launcher exit, including after a crash. The launcher also watches Electron.
// Kept as Level-3 fallback when neither the prebuilt exe nor csc.exe is available.
const powershellLauncher = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
try {
  $file = $env:AHA_PILOT_JOB_FILE
  $commandLine = $env:AHA_PILOT_JOB_ARGS
  $owner = [uint32] $env:AHA_PILOT_JOB_OWNER
  Remove-Item Env:AHA_PILOT_JOB_FILE, Env:AHA_PILOT_JOB_ARGS, Env:AHA_PILOT_JOB_OWNER
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class AhaCodexJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessTime, PerJobTime;
    public uint Flags;
    public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JobLimits {
    public BasicLimits Basic;
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfo {
    public int Size;
    public IntPtr Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
    public ushort ShowWindow, ReservedSize;
    public IntPtr Reserved2, Input, Output, Error;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx {
    public StartupInfo Start;
    public IntPtr Attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint ProcessId, ThreadId;
  }

  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, uint size);
  [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr previousSize);
  [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CreateProcess(string file, StringBuilder args, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int handle);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError=true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate, uint access, bool inherit, uint flags);
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32", SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

  static void Check(bool success) {
    if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static IntPtr Inherit(int handle) {
    IntPtr raw = GetStdHandle(handle);
    if (raw == IntPtr.Zero || raw == new IntPtr(-1)) return IntPtr.Zero;
    IntPtr result;
    IntPtr self = GetCurrentProcess();
    Check(DuplicateHandle(self, raw, self, out result, 0, true, 2));
    return result;
  }

  public static int Run(string file, string commandLine, uint ownerId) {
    IntPtr job = IntPtr.Zero, owner = IntPtr.Zero, jobSlot = IntPtr.Zero, list = IntPtr.Zero;
    IntPtr input = IntPtr.Zero, output = IntPtr.Zero, error = IntPtr.Zero;
    bool initialized = false;
    ProcessInfo process = new ProcessInfo();
    try {
      owner = OpenProcess(0x00100000, false, ownerId);
      Check(owner != IntPtr.Zero);
      job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
      Check(job != IntPtr.Zero);
      JobLimits limits = new JobLimits();
      limits.Basic.Flags = 0x00002000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      Check(SetInformationJobObject(job, 9, ref limits, (uint) Marshal.SizeOf(typeof(JobLimits))));

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      Check(size != IntPtr.Zero);
      list = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(list, 1, 0, ref size));
      initialized = true;
      jobSlot = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobSlot, job);
      // PROC_THREAD_ATTRIBUTE_JOB_LIST assigns the child before it executes.
      Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x0002000D), jobSlot,
        new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));

      input = Inherit(-10);
      output = Inherit(-11);
      error = Inherit(-12);
      bool hasStdHandles = input != IntPtr.Zero || output != IntPtr.Zero || error != IntPtr.Zero;
      StartupInfoEx startup = new StartupInfoEx();
      startup.Start.Size = Marshal.SizeOf(typeof(StartupInfoEx));
      if (hasStdHandles) {
        startup.Start.Flags = 0x100;
        startup.Start.Input = input;
        startup.Start.Output = output;
        startup.Start.Error = error;
      }
      startup.Attributes = list;
      Check(CreateProcess(file, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
        hasStdHandles, 0x08080000, IntPtr.Zero, null, ref startup, out process));

      uint completed = WaitForMultipleObjects(2, new IntPtr[] { process.Process, owner }, false, 0xffffffff);
      if (completed == 1) return 1;
      Check(completed == 0);
      uint code;
      Check(GetExitCodeProcess(process.Process, out code));
      return unchecked((int) code);
    } finally {
      if (job != IntPtr.Zero) CloseHandle(job);
      foreach (IntPtr handle in new IntPtr[] { process.Thread, process.Process, input, output, error, owner }) {
        if (handle != IntPtr.Zero) CloseHandle(handle);
      }
      if (initialized) DeleteProcThreadAttributeList(list);
      if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
      if (jobSlot != IntPtr.Zero) Marshal.FreeHGlobal(jobSlot);
    }
  }
}
'@
  exit ([AhaCodexJob]::Run($file, $commandLine, $owner))
} catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}
`;

export type WindowsJobLauncherResolution =
  | { kind: 'prebuilt'; exePath: string }
  | { kind: 'compiled'; exePath: string }
  | { kind: 'powershell' };

export interface ResolveWindowsJobLauncherOptions {
  /** Override prebuilt exe path for testing. */
  prebuiltExePath?: string;
  /** Override candidate C# source paths for Level-2 compilation testing. */
  sourcePaths?: readonly string[];
  /** Override cache directory for Level-2 compiled exe (defaults to per-user private cache dir). */
  cacheDir?: string;
  /** Override Windows SystemRoot used to locate csc.exe. */
  systemRoot?: string;
  /** Override csc.exe path (pass null to simulate missing csc.exe). */
  cscPath?: string | null;
  /** Override compilation step for deterministic tests. */
  compile?: (cscPath: string, sourcePath: string, outExePath: string) => void;
}

export type WindowsJobLauncherSpawn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    windowsHide: boolean;
    stdio: 'pipe';
    env: NodeJS.ProcessEnv;
  },
) => ChildProcessWithoutNullStreams;

export interface WindowsJobLauncherTestHooks {
  /** Default resolution options applied when resolveWindowsJobLauncher() is called without arguments. */
  defaultResolveOptions?: ResolveWindowsJobLauncherOptions | null;
  /** Override child_process.spawn for deterministic error self-heal tests. */
  spawnImpl?: WindowsJobLauncherSpawn | null;
  /** Override clock for deterministic blacklist TTL tests. */
  now?: (() => number) | null;
}

const CSC_COMPILE_TIMEOUT_MS = 30_000;
const LAUNCHER_SOURCE_HASH_HEX_LEN = 32;
const LAUNCHER_BLOCK_TTL_MS = 5 * 60_000;
const LAUNCHER_SELF_HEAL_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EBUSY', 'EPERM']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

let cachedResolution: WindowsJobLauncherResolution | null = null;
let cachedEncodedPowershell: string | null = null;
const blockedLauncherPaths = new Map<string, number>();
let defaultResolveOptionsForTests: ResolveWindowsJobLauncherOptions | null = null;
let spawnImplForTests: WindowsJobLauncherSpawn | null = null;
let nowForTests: (() => number) | null = null;

function currentTimeMs(): number {
  return nowForTests ? nowForTests() : Date.now();
}

function isRegularNonEmptyFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function sha256File(filePath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function sidecarSha256Path(exePath: string): string {
  return `${exePath}.sha256`;
}

function hasValidSidecarSha256(exePath: string, shaPath: string = sidecarSha256Path(exePath)): boolean {
  if (!isRegularNonEmptyFile(exePath) || !isRegularNonEmptyFile(shaPath)) {
    return false;
  }
  try {
    const expected = readFileSync(shaPath, 'utf8').trim().toLowerCase();
    if (!SHA256_HEX_RE.test(expected)) return false;
    const actual = sha256File(exePath);
    return actual !== null && actual === expected;
  } catch {
    return false;
  }
}

function launcherPathKey(exePath: string): string {
  const resolved = resolve(exePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pruneExpiredBlockedPaths(now: number = currentTimeMs()): boolean {
  let pruned = false;
  for (const [key, expiresAt] of blockedLauncherPaths) {
    if (now >= expiresAt) {
      blockedLauncherPaths.delete(key);
      pruned = true;
    }
  }
  return pruned;
}

function blockLauncherPath(exePath: string, now: number = currentTimeMs()): void {
  blockedLauncherPaths.set(launcherPathKey(exePath), now + LAUNCHER_BLOCK_TTL_MS);
}

function isLauncherPathBlocked(exePath: string, now: number = currentTimeMs()): boolean {
  const key = launcherPathKey(exePath);
  const expiresAt = blockedLauncherPaths.get(key);
  if (expiresAt === undefined) return false;
  if (now >= expiresAt) {
    blockedLauncherPaths.delete(key);
    return false;
  }
  return true;
}

function isCachedResolutionUsable(resolution: WindowsJobLauncherResolution): boolean {
  if (resolution.kind === 'powershell') {
    return !pruneExpiredBlockedPaths();
  }
  if (isLauncherPathBlocked(resolution.exePath)) return false;
  if (resolution.kind === 'compiled') {
    return hasValidSidecarSha256(resolution.exePath);
  }
  return isRegularNonEmptyFile(resolution.exePath);
}

function handleLauncherSpawnError(resolution: WindowsJobLauncherResolution, err: unknown): boolean {
  if (resolution.kind === 'powershell') return false;
  const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
    ? err.code
    : '';
  if (!LAUNCHER_SELF_HEAL_ERROR_CODES.has(code)) return false;
  blockLauncherPath(resolution.exePath);
  cachedResolution = null;
  return true;
}

/** Resets in-process launcher cache and blacklist state (and optional test hooks). */
export function resetWindowsJobLauncherCacheForTests(hooks?: WindowsJobLauncherTestHooks): void {
  cachedResolution = null;
  cachedEncodedPowershell = null;
  blockedLauncherPaths.clear();
  defaultResolveOptionsForTests = hooks?.defaultResolveOptions ?? null;
  spawnImplForTests = hooks?.spawnImpl ?? null;
  nowForTests = hooks?.now ?? null;
}

/**
 * Resolves the default per-user private directory for Level-2 compiled launcher binaries.
 * Prefers %LOCALAPPDATA%\AhaStudio\launcher-cache, falling back to ~/.ahastudio/launcher-cache,
 * and finally os.tmpdir()/ahastudio-launcher-cache only when neither is available.
 */
export function defaultWindowsJobLauncherCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  getHomeDir: () => string = homedir,
  getTmpDir: () => string = tmpdir,
): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return join(localAppData, 'AhaStudio', 'launcher-cache');
  }
  try {
    const home = getHomeDir().trim();
    if (home) {
      return join(home, '.ahastudio', 'launcher-cache');
    }
  } catch {
    // Fall through to tmpdir fallback when homedir() cannot be resolved.
  }
  return join(getTmpDir(), 'ahastudio-launcher-cache');
}

/** Rewrites an app.asar file path to its asarUnpack location, matching repo convention. */
export function unpackAsarPath(filePath: string): string {
  return filePath.replace(/\.asar([\\/])/, '.asar.unpacked$1');
}

export function quoteWindowsArgument(argument: string): string {
  const escaped = argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return '"' + escaped + '"';
}

export function findWindowsCsc(
  systemRoot: string = process.env.SystemRoot ?? 'C:\\Windows',
  exists: (candidate: string) => boolean = isRegularNonEmptyFile,
): string | null {
  const candidates = [
    win32.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    win32.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function defaultPrebuiltExePath(): string {
  return unpackAsarPath(fileURLToPath(new URL('./aha-job-launcher.exe', import.meta.url)));
}

function defaultSourcePaths(): string[] {
  const bundled = unpackAsarPath(fileURLToPath(new URL('./aha-job-launcher.cs', import.meta.url)));
  const here = dirname(fileURLToPath(import.meta.url));
  const repoSource = resolve(here, '..', '..', 'electron', 'orchestration', 'aha-job-launcher.cs');
  return bundled === repoSource ? [bundled] : [bundled, repoSource];
}

function defaultCompileWithCsc(cscPath: string, sourcePath: string, outExePath: string): void {
  execFileSync(
    cscPath,
    ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${outExePath}`, sourcePath],
    { windowsHide: true, timeout: CSC_COMPILE_TIMEOUT_MS, stdio: 'ignore' },
  );
}

function resolveLauncherUncached(options?: ResolveWindowsJobLauncherOptions): WindowsJobLauncherResolution {
  // Level 1: Prebuilt exe compiled at build time (dist-electron or app.asar.unpacked).
  const prebuiltExePath = options?.prebuiltExePath ?? defaultPrebuiltExePath();
  if (!isLauncherPathBlocked(prebuiltExePath) && isRegularNonEmptyFile(prebuiltExePath)) {
    return { kind: 'prebuilt', exePath: prebuiltExePath };
  }

  // Level 2: One-time atomic compile of aha-job-launcher.cs into a private content-hashed cache.
  try {
    const sourceCandidates = options?.sourcePaths ?? defaultSourcePaths();
    const sourcePath = sourceCandidates.find((candidate) => isRegularNonEmptyFile(candidate));
    const cscPath = options && 'cscPath' in options
      ? (options.cscPath ?? null)
      : findWindowsCsc(options?.systemRoot);
    if (sourcePath && cscPath) {
      const sourceBytes = readFileSync(sourcePath);
      const hash = createHash('sha256').update(sourceBytes).digest('hex').slice(0, LAUNCHER_SOURCE_HASH_HEX_LEN);
      const cacheDir = options?.cacheDir ?? defaultWindowsJobLauncherCacheDir();
      const targetExe = join(cacheDir, `aha-job-launcher-${hash}.exe`);
      const targetSha = sidecarSha256Path(targetExe);

      if (!isLauncherPathBlocked(targetExe)) {
        if (hasValidSidecarSha256(targetExe, targetSha)) {
          return { kind: 'compiled', exePath: targetExe };
        }
        // Clean up colliding directories, 0-byte files, or mismatched exe+sha256 pairs without
        // disturbing a concurrent publisher that has renamed targetExe and is about to rename targetSha.
        if (existsSync(targetExe)) {
          const st = statSync(targetExe);
          if (st.isDirectory() || st.size === 0 || existsSync(targetSha)) {
            rmSync(targetExe, { recursive: true, force: true });
          }
        }
        if (existsSync(targetSha)) {
          rmSync(targetSha, { recursive: true, force: true });
        }

        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const nonce = `${process.pid}.${randomBytes(6).toString('hex')}`;
        const tmpExe = join(cacheDir, `aha-job-launcher-${hash}.${nonce}.tmp.exe`);
        const tmpSha = join(cacheDir, `aha-job-launcher-${hash}.${nonce}.tmp.sha256`);
        const compile = options?.compile ?? defaultCompileWithCsc;
        try {
          compile(cscPath, sourcePath, tmpExe);
          if (!isRegularNonEmptyFile(tmpExe)) {
            throw new Error('Compiler did not produce a non-empty launcher executable');
          }
          const exeDigest = sha256File(tmpExe);
          if (!exeDigest) {
            throw new Error('Failed to hash compiled launcher executable');
          }
          writeFileSync(tmpSha, `${exeDigest}\n`, { encoding: 'utf8', mode: 0o600 });
          let publishedExe = false;
          try {
            renameSync(tmpExe, targetExe);
            publishedExe = true;
          } catch (error) {
            // Another process may have published the same content-hashed exe concurrently.
            if (!hasValidSidecarSha256(targetExe, targetSha)) throw error;
          }
          if (publishedExe) {
            renameSync(tmpSha, targetSha);
          }
        } finally {
          rmSync(tmpExe, { force: true });
          rmSync(tmpSha, { force: true });
        }
        if (hasValidSidecarSha256(targetExe, targetSha)) {
          return { kind: 'compiled', exePath: targetExe };
        }
      }
    }
  } catch {
    // Any compilation or filesystem error falls through seamlessly to Level 3.
  }

  // Level 3: Legacy PowerShell + Add-Type fallback.
  return { kind: 'powershell' };
}

/**
 * Resolves the Windows Job Object launcher using the 3-tier fallback strategy:
 * prebuilt exe -> content-hashed private csc.exe cache -> PowerShell Add-Type.
 * Calling without options uses and populates the self-healing in-process cache.
 */
export function resolveWindowsJobLauncher(options?: ResolveWindowsJobLauncherOptions): WindowsJobLauncherResolution {
  if (options) {
    return resolveLauncherUncached(options);
  }
  if (cachedResolution && !isCachedResolutionUsable(cachedResolution)) {
    cachedResolution = null;
  }
  if (!cachedResolution) {
    cachedResolution = resolveLauncherUncached(defaultResolveOptionsForTests ?? undefined);
  }
  return cachedResolution;
}

/** Spawns a child under a specific resolved launcher mode (used by spawnWindowsCodexJob and tests). */
export function spawnWindowsCodexJobWithLauncher(
  resolution: WindowsJobLauncherResolution,
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const jobEnv: NodeJS.ProcessEnv = {
    ...env,
    AHA_PILOT_JOB_FILE: file,
    AHA_PILOT_JOB_ARGS: [file, ...args].map(quoteWindowsArgument).join(' '),
    AHA_PILOT_JOB_OWNER: String(process.pid),
  };
  const spawnImpl = spawnImplForTests ?? spawn;

  if (resolution.kind !== 'powershell') {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnImpl(resolution.exePath, [], {
        cwd,
        windowsHide: true,
        stdio: 'pipe',
        env: jobEnv,
      });
    } catch (error) {
      handleLauncherSpawnError(resolution, error);
      throw error;
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      handleLauncherSpawnError(resolution, error);
    });
    return child;
  }

  const powershell = win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (!cachedEncodedPowershell) {
    cachedEncodedPowershell = Buffer.from(powershellLauncher, 'utf16le').toString('base64');
  }
  return spawnImpl(
    powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', cachedEncodedPowershell],
    {
      cwd,
      windowsHide: true,
      stdio: 'pipe',
      env: jobEnv,
    },
  );
}

export function spawnWindowsCodexJob(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return spawnWindowsCodexJobWithLauncher(resolveWindowsJobLauncher(), file, args, cwd, env);
}
