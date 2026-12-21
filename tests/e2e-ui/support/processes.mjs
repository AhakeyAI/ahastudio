// Process listing / killing scoped strictly to one test's temp root: a process matches only when
// its command line contains the root path. Never kill by image name — the developer may run their
// own Electron apps. Listing failures reject: a failed listing must never look like "no processes".

import { execFile } from 'node:child_process';
import { join } from 'node:path';

function normalize(text) {
  const swapped = text.replace(/\\/g, '/');
  return process.platform === 'win32' ? swapped.toLowerCase() : swapped;
}

function listWindows() {
  return new Promise((resolvePromise, reject) => {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;'
      + 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`powershell process listing failed: ${error.message}; stderr: ${stderr}`));
      const trimmed = stdout.trim();
      if (!trimmed) return resolvePromise([]);
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (parseError) {
        return reject(new Error(`powershell process listing returned no JSON: ${parseError.message}; out: ${trimmed.slice(0, 300)}`));
      }
      // ConvertTo-Json serializes a single result as one object instead of a one-element array.
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      resolvePromise(rows
        .filter((row) => Number.isInteger(row?.ProcessId) && row.ProcessId > 0)
        .map((row) => ({ pid: row.ProcessId, cmdline: row.CommandLine ?? '' })));
    });
  });
}

function listPosix() {
  return new Promise((resolvePromise, reject) => {
    // -ww: neither macOS nor procps may truncate the command line at the terminal width.
    execFile('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`ps process listing failed: ${error.message}; stderr: ${stderr}`));
      const rows = [];
      for (const line of stdout.split(/\r?\n/)) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/);
        if (match) rows.push({ pid: Number(match[1]), cmdline: match[2] });
      }
      resolvePromise(rows);
    });
  });
}

export async function listProcesses() {
  return process.platform === 'win32' ? listWindows() : listPosix();
}

/** Every process whose command line mentions the temp root (Electron main / renderers, the daemon). */
export async function listRootProcesses(root) {
  const needle = normalize(root);
  const all = await listProcesses();
  return all.filter((row) => row.cmdline && normalize(row.cmdline).includes(needle));
}

/** Failure hygiene only: force-kill whatever still references the temp root. */
export async function killRootProcesses(root) {
  let rows = [];
  try {
    rows = await listRootProcesses(root);
  } catch { /* hygiene may swallow; the assertion path in leakCheck may not */ }
  for (const row of rows) {
    try { process.kill(row.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return rows.length;
}
