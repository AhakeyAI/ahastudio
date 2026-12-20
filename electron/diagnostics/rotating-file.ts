import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const MiB = 1024 * 1024;

export interface RotatingFileOptions {
  file: string;
  /** Rotate when the active file would grow past this size. */
  maxFileBytes?: number;
  /** Files kept per stream, counting the active one (`x.log`, `x.log.1` … `x.log.<n-1>`). */
  maxFiles?: number;
  /** Hard cap for every rotated log in the same directory; oldest rotated files go first. */
  totalCapBytes?: number;
}

/**
 * Size-rotated append-only file. Every operation swallows I/O errors: a full disk, a read-only
 * directory or a locked file must never take down the process that is trying to report a problem.
 * Async writes are serialized through one promise chain; sync writes are used on fatal paths only.
 */
export class RotatingFile {
  readonly file: string;
  readonly dir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly totalCapBytes: number;
  private size: number | null = null;
  private chain: Promise<void> = Promise.resolve();
  private failures = 0;

  constructor(options: RotatingFileOptions) {
    this.file = options.file;
    this.dir = dirname(options.file);
    this.maxFileBytes = Math.max(4 * 1024, options.maxFileBytes ?? 5 * MiB);
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? 5));
    this.totalCapBytes = Math.max(this.maxFileBytes, options.totalCapBytes ?? 100 * MiB);
  }

  /** Write failures since construction (for tests and self-diagnostics). */
  get failureCount(): number { return this.failures; }

  appendSync(text: string): boolean {
    if (!text) return true;
    try {
      const bytes = Buffer.byteLength(text);
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (this.size === null) this.size = fileSizeSync(this.file);
      if (this.size > 0 && this.size + bytes > this.maxFileBytes) this.rotateSync();
      appendFileSync(this.file, text, { encoding: 'utf8', mode: 0o600 });
      this.size += bytes;
      return true;
    } catch {
      this.failures += 1;
      this.size = null;
      return false;
    }
  }

  append(text: string): Promise<void> {
    if (!text) return this.chain;
    const run = async () => {
      try {
        const bytes = Buffer.byteLength(text);
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        if (this.size === null) this.size = await stat(this.file).then(info => info.size, () => 0);
        if (this.size > 0 && this.size + bytes > this.maxFileBytes) await this.rotate();
        await appendFile(this.file, text, { encoding: 'utf8', mode: 0o600 });
        this.size += bytes;
      } catch {
        this.failures += 1;
        this.size = null;
      }
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  /** Resolves once every queued async write settled. */
  flush(): Promise<void> {
    return this.chain;
  }

  private rotatedName(index: number): string {
    return `${this.file}.${index}`;
  }

  private rotateSync(): void {
    try {
      if (this.maxFiles <= 1) {
        unlinkSync(this.file);
      } else {
        try { unlinkSync(this.rotatedName(this.maxFiles - 1)); } catch { /* absent */ }
        for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
          try { renameSync(this.rotatedName(index), this.rotatedName(index + 1)); } catch { /* absent */ }
        }
        renameSync(this.file, this.rotatedName(1));
      }
    } catch { /* rotation is best effort; appending continues */ }
    this.size = fileSizeSync(this.file);
    enforceDirectoryCapSync(this.dir, this.totalCapBytes);
  }

  private async rotate(): Promise<void> {
    try {
      if (this.maxFiles <= 1) {
        await unlink(this.file);
      } else {
        await unlink(this.rotatedName(this.maxFiles - 1)).catch(() => undefined);
        for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
          await rename(this.rotatedName(index), this.rotatedName(index + 1)).catch(() => undefined);
        }
        await rename(this.file, this.rotatedName(1));
      }
    } catch { /* rotation is best effort */ }
    this.size = await stat(this.file).then(info => info.size, () => 0);
    enforceDirectoryCapSync(this.dir, this.totalCapBytes);
  }
}

function fileSizeSync(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

const ROTATED = /\.(?:log|jsonl)\.\d+$/;
const ACTIVE = /\.(?:log|jsonl)$/;

/**
 * Keeps every log stream in `dir` under `capBytes` together. Rotated files go first, oldest
 * first; active files are only truncated by deletion when rotated files alone cannot meet the cap.
 */
export function enforceDirectoryCapSync(dir: string, capBytes: number): void {
  try {
    const entries = readdirSync(dir)
      .filter(name => ROTATED.test(name) || ACTIVE.test(name))
      .map(name => {
        try {
          const info = statSync(join(dir, name));
          return info.isFile() ? { name, size: info.size, mtime: info.mtimeMs, rotated: ROTATED.test(name) } : null;
        } catch { return null; }
      })
      .filter((entry): entry is { name: string; size: number; mtime: number; rotated: boolean } => entry !== null);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total <= capBytes) return;
    const order = [
      ...entries.filter(entry => entry.rotated).sort((a, b) => a.mtime - b.mtime),
      ...entries.filter(entry => !entry.rotated).sort((a, b) => a.mtime - b.mtime),
    ];
    for (const entry of order) {
      if (total <= capBytes) break;
      try {
        unlinkSync(join(dir, entry.name));
        total -= entry.size;
      } catch { /* locked or gone */ }
    }
  } catch { /* directory missing */ }
}

/** All files of a rotated stream, newest last (`x.log.4` … `x.log.1`, `x.log`). */
export function rotatedSiblings(file: string): string[] {
  try {
    const dir = dirname(file);
    const base = basename(file);
    const numbered = readdirSync(dir)
      .map(name => ({ name, match: name.startsWith(`${base}.`) ? /^\d+$/.exec(name.slice(base.length + 1)) : null }))
      .filter(entry => entry.match)
      .sort((a, b) => Number(b.match![0]) - Number(a.match![0]))
      .map(entry => join(dir, entry.name));
    return [...numbered, file];
  } catch {
    return [file];
  }
}
