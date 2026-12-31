// Copy non-TS runtime files referenced at runtime in dist-electron/, and compile
// the Windows Win32 Job Object launcher when building on Windows.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  ['electron/preload.cjs', 'dist-electron/preload.cjs'],
  ['electron/agent/agent-hook-relay.cjs', 'dist-electron/agent/agent-hook-relay.cjs'],
  ['electron/agent-runtime/agent-mcp-server.cjs', 'dist-electron/agent-runtime/agent-mcp-server.cjs'],
  ['electron/terminal-daemon/windows-pipe-acl.ps1', 'dist-electron/terminal-daemon/windows-pipe-acl.ps1'],
  ['electron/orchestration/aha-job-launcher.cs', 'dist-electron/orchestration/aha-job-launcher.cs'],
];

function isRegularNonEmptyFile(filePath) {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function copyRuntimePreloads() {
  for (const [srcRel, destRel] of files) {
    const src = join(root, srcRel);
    const dest = join(root, destRel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
}

export function findWindowsCsc(systemRoot = process.env.SystemRoot || 'C:\\Windows') {
  const candidates = [
    join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((candidate) => isRegularNonEmptyFile(candidate)) ?? null;
}

export function compileWindowsJobLauncher(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { compiled: false, skipped: true, reason: 'non-win32' };
  const src = options.src ?? join(root, 'electron/orchestration/aha-job-launcher.cs');
  const dest = options.dest ?? join(root, 'dist-electron/orchestration/aha-job-launcher.exe');
  const stampPath = options.stampPath ?? join(dirname(dest), 'aha-job-launcher.cs.sha256');
  const sourceHash = createHash('sha256').update(readFileSync(src)).digest('hex');

  if (isRegularNonEmptyFile(dest) && isRegularNonEmptyFile(stampPath)) {
    try {
      const recordedHash = readFileSync(stampPath, 'utf8').trim().toLowerCase();
      if (recordedHash === sourceHash) {
        return { compiled: false, skipped: true, reason: 'up-to-date', sourceHash };
      }
    } catch {
      // Fall through and recompile if reading the hash stamp fails.
    }
  }

  const cscPath = 'cscPath' in options ? options.cscPath : findWindowsCsc();
  if (!cscPath) {
    console.warn('[copy-preloads] csc.exe not found; skipping aha-job-launcher.exe build (runtime fallback will be used).');
    return { compiled: false, skipped: true, reason: 'no-csc', sourceHash };
  }

  mkdirSync(dirname(dest), { recursive: true });
  mkdirSync(dirname(stampPath), { recursive: true });
  try {
    if (existsSync(dest) && statSync(dest).isDirectory()) {
      rmSync(dest, { recursive: true, force: true });
    }
    if (existsSync(stampPath) && statSync(stampPath).isDirectory()) {
      rmSync(stampPath, { recursive: true, force: true });
    }
  } catch {
    // Let compile/rename surface any unrecoverable filesystem error.
  }

  const nonce = `${process.pid}.${randomBytes(4).toString('hex')}`;
  const tmpDest = `${dest}.${nonce}.tmp.exe`;
  const tmpStamp = `${stampPath}.${nonce}.tmp`;
  const compile = options.compile ?? ((compiler, sourceFile, outExe) => {
    execFileSync(
      compiler,
      ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${outExe}`, sourceFile],
      { windowsHide: true, timeout: 30_000, stdio: 'pipe', encoding: 'utf8' },
    );
  });

  try {
    compile(cscPath, src, tmpDest);
    if (!isRegularNonEmptyFile(tmpDest)) {
      throw new Error(`Compiler did not produce a non-empty executable at ${tmpDest}`);
    }
    renameSync(tmpDest, dest);
    writeFileSync(tmpStamp, `${sourceHash}\n`, 'utf8');
    renameSync(tmpStamp, stampPath);
    return { compiled: true, skipped: false, sourceHash };
  } catch (error) {
    rmSync(tmpDest, { force: true });
    rmSync(tmpStamp, { force: true });
    const detail = error && typeof error === 'object'
      ? [error.stdout, error.stderr].filter(Boolean).join('\n').trim()
      : '';
    throw new Error(
      `Failed to compile aha-job-launcher.cs with ${cscPath}${detail ? `:\n${detail}` : ''}`,
      { cause: error },
    );
  }
}

const isDirectRun = Boolean(process.argv[1]) && (
  process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
    : resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
);

if (isDirectRun) {
  copyRuntimePreloads();
  compileWindowsJobLauncher();
}
