// Copy non-TS runtime files referenced at runtime in dist-electron/, and compile
// the Windows Win32 Job Object launcher when building on Windows.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  ['electron/preload.cjs', 'dist-electron/preload.cjs'],
  ['electron/agent/agent-hook-relay.cjs', 'dist-electron/agent/agent-hook-relay.cjs'],
  ['electron/agent-runtime/agent-mcp-server.cjs', 'dist-electron/agent-runtime/agent-mcp-server.cjs'],
  ['electron/terminal-daemon/windows-pipe-acl.ps1', 'dist-electron/terminal-daemon/windows-pipe-acl.ps1'],
  ['electron/orchestration/aha-job-launcher.cs', 'dist-electron/orchestration/aha-job-launcher.cs'],
];

for (const [srcRel, destRel] of files) {
  const src = join(root, srcRel);
  const dest = join(root, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function findWindowsCsc() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function compileWindowsJobLauncher() {
  if (process.platform !== 'win32') return;
  const src = join(root, 'electron/orchestration/aha-job-launcher.cs');
  const dest = join(root, 'dist-electron/orchestration/aha-job-launcher.exe');
  if (existsSync(dest)) {
    try {
      if (statSync(dest).mtimeMs >= statSync(src).mtimeMs) return;
    } catch {
      // Fall through and recompile if stat fails.
    }
  }
  const cscPath = findWindowsCsc();
  if (!cscPath) {
    console.warn('[copy-preloads] csc.exe not found; skipping aha-job-launcher.exe build (runtime fallback will be used).');
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  const tmpDest = `${dest}.${process.pid}.tmp.exe`;
  try {
    execFileSync(
      cscPath,
      ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${tmpDest}`, src],
      { windowsHide: true, timeout: 30_000, stdio: 'pipe', encoding: 'utf8' },
    );
    renameSync(tmpDest, dest);
  } catch (error) {
    rmSync(tmpDest, { force: true });
    const detail = error && typeof error === 'object'
      ? [error.stdout, error.stderr].filter(Boolean).join('\n').trim()
      : '';
    throw new Error(
      `Failed to compile aha-job-launcher.cs with ${cscPath}${detail ? `:\n${detail}` : ''}`,
      { cause: error },
    );
  }
}

compileWindowsJobLauncher();
