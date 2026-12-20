import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { redactText, redactValue, serializeError } from './redaction.js';

/**
 * Builds the person-exportable diagnostic folder: a redacted summary, redacted rolling logs and
 * breadcrumbs, and a list of crash dumps. Pure Node so the startup recovery path can reuse it.
 * Database files are never copied, whatever directory they show up in.
 */

const LOG_NAME = /^[A-Za-z0-9._-]+\.(?:log|jsonl)(?:\.\d+)?$/;
const DATABASE_NAME = /\.(?:db|sqlite|sqlite3)(?:-wal|-shm|-journal)?$/i;
export const MAX_LOG_EXPORT_BYTES = 5 * 1024 * 1024;

export function diagnosticsStamp(now = Date.now()): string {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** Reads the tail of a file, at most `maxBytes`, dropping a partial first line when cut. */
async function readTail(file: string, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    let text = buffer.toString('utf8');
    const truncated = size > length;
    if (truncated) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : text;
    }
    return { text, truncated };
  } finally {
    await handle.close();
  }
}

/** Copies every rotating log / breadcrumb file in `logsDir` into `targetDir`, redacted. */
export async function copyRedactedLogs(
  logsDir: string,
  targetDir: string,
  secrets: readonly string[] = [],
  maxBytesPerFile = MAX_LOG_EXPORT_BYTES,
): Promise<{ copied: string[]; skipped: Array<{ name: string; reason: string }> }> {
  const copied: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  let names: string[] = [];
  try {
    names = (await readdir(logsDir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') skipped.push({ name: logsDir, reason: serializeError(error).message });
    return { copied, skipped };
  }
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  for (const name of names) {
    if (DATABASE_NAME.test(name)) { skipped.push({ name, reason: 'database' }); continue; }
    if (!LOG_NAME.test(name)) continue;
    const source = join(logsDir, name);
    try {
      const info = await lstat(source);
      if (!info.isFile()) continue;
      const { text, truncated } = await readTail(source, maxBytesPerFile);
      const body = (truncated ? `[earlier lines omitted: file was ${info.size} bytes]\n` : '') + redactText(text, secrets);
      await writeFile(join(targetDir, name), body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      copied.push(name);
    } catch (error) {
      skipped.push({ name, reason: serializeError(error).message });
    }
  }
  return { copied, skipped };
}

export interface CrashDumpEntry {
  name: string;
  path: string;
  modifiedAt: string;
  size: number;
}

/** Crashpad minidumps (`*.dmp`) under the crash dump directory, newest first. */
export async function listCrashDumps(dir: string, limit = 50): Promise<CrashDumpEntry[]> {
  const found: CrashDumpEntry[] = [];
  const walk = async (current: string, depth: number) => {
    if (depth > 4 || found.length > 500) return;
    let entries: import('node:fs').Dirent[] = [];
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && /\.dmp$/i.test(entry.name)) {
        try {
          const info = await lstat(full);
          found.push({ name: entry.name, path: relative(dir, full), modifiedAt: new Date(info.mtimeMs).toISOString(), size: info.size });
        } catch { /* vanished */ }
      }
    }
  };
  await walk(dir, 0);
  return found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, limit);
}

/** Runs one summary probe; a failure or a hang becomes `{ error }` instead of failing the export. */
export async function collectSection<T>(probe: () => T | Promise<T>, timeoutMs = 5_000): Promise<T | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(probe),
      new Promise<{ error: string }>(resolve => {
        timer = setTimeout(() => resolve({ error: `timed out after ${timeoutMs}ms` }), timeoutMs);
      }),
    ]);
  } catch (error) {
    const detail = serializeError(error);
    return { error: `${detail.name}: ${detail.message}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RuntimeDiagnosticsInput {
  destination: string;
  logsDir: string;
  crashDumpsDir?: string;
  summary: Record<string, unknown>;
  /** Exact secrets to mask on top of the registered providers and credential patterns. */
  secrets?: readonly string[];
  now?: () => number;
}

export interface RuntimeDiagnosticsResult {
  dir: string;
  summaryFile: string;
  logs: string[];
  skipped: Array<{ name: string; reason: string }>;
  crashDumps: number;
}

export async function exportRuntimeDiagnostics(input: RuntimeDiagnosticsInput): Promise<RuntimeDiagnosticsResult> {
  const now = input.now ?? Date.now;
  const secrets = input.secrets ?? [];
  const base = join(input.destination, `ahastudio-diagnostics-${diagnosticsStamp(now())}`);
  let dir = base;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await mkdir(dir, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 20) throw error;
      dir = `${base}-${attempt}`;
    }
  }
  const logs = await copyRedactedLogs(input.logsDir, join(dir, 'logs'), secrets);
  const dumps = input.crashDumpsDir ? await listCrashDumps(input.crashDumpsDir) : [];
  await writeFile(join(dir, 'crash-dumps.json'), JSON.stringify({
    directory: 'crash-dumps',
    note: 'Minidumps are listed only; they may contain process memory and are never copied automatically.',
    dumps: dumps.map(dump => ({ ...dump, name: redactText(dump.name, secrets), path: redactText(dump.path, secrets) })),
  }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const summaryFile = join(dir, 'summary.json');
  await writeFile(summaryFile, JSON.stringify(redactValue({
    ...input.summary,
    bundle: {
      createdAt: new Date(now()).toISOString(),
      redacted: true,
      excluded: ['*.db', '*.db-wal', '*.db-shm', 'API keys and tokens', 'crash dump contents'],
      logs: logs.copied,
      skipped: logs.skipped,
      crashDumpCount: dumps.length,
    },
  }, secrets), null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { dir, summaryFile, logs: logs.copied, skipped: logs.skipped, crashDumps: dumps.length };
}
