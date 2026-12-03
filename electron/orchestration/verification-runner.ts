import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { runGitCommand } from '../git/git-exec.js';
import type { OrchestrationVerificationCommandResult } from './orchestration-types.js';
import { normalizeRelativePosixPath } from './verification-config.js';

/** Raw bytes kept from the end of a command's output before redaction. */
const OUTPUT_BUFFER_BYTES = 64 * 1024;
/** Characters of redacted output kept on the record. */
export const OUTPUT_TAIL_CHARS = 4_000;
const MAX_COPY_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 5_000;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '<redacted private key>'],
  [/\b(?:sk|rk)-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, '<redacted>'],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g, '<redacted>'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '<redacted>'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted>'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '<redacted>'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, '<redacted>'],
  [/\baha_dispatch_[0-9a-f-]{36}\b/gi, '<redacted>'],
  [/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>'],
  [/(\b[a-z]+:\/\/[^\s:/@]+:)[^\s@/]+@/gi, '$1<redacted>@'],
  [/((?:[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential)[A-Za-z0-9_.-]*)["']?\s*[:=]\s*)(["']?)[^\s"',;}]{4,}/gi, '$1$2<redacted>'],
];

/**
 * Redacts credentials from verification output: exact known secrets (copied `.env` values,
 * secret-looking environment variables, dispatch credentials) and common token shapes.
 */
export function redactVerificationOutput(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of [...new Set(secrets)].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('<redacted>');
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Values of `KEY=VALUE` lines, used to redact a copied env file's contents from command output. */
export function envFileSecretValues(text: string): string[] {
  const values: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*[=:]\s*(.*)$/.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value && value.length >= 6) values.push(value);
  }
  return values;
}

/** The environment verification commands run with: no AhaStation credentials or Electron-as-Node switch. */
export function verificationEnvironment(base: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; secrets: string[] } {
  const env: NodeJS.ProcessEnv = {};
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || /^AHA_/i.test(key) || key === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = value;
    if (/TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL/i.test(key) && value.length >= 8) secrets.push(value);
  }
  env.AHA_VERIFICATION = '1';
  return { env, secrets };
}

const execFileAsync = promisify(execFile);

/**
 * Stops the command and everything it started: `taskkill /T` walks the Windows process tree, and on
 * POSIX the command leads its own process group (`detached`), so signalling `-pid` reaches it all.
 */
export async function killVerificationTree(child: Pick<ChildProcess, 'pid' | 'kill'>): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await execFileAsync(taskkill, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 10_000 }).catch(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

export interface VerificationCommandInput {
  name: string;
  command: string;
  required: boolean;
  timeoutMs: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  secrets: readonly string[];
  signal?: AbortSignal;
  now?: () => number;
}

/** Runs one shell command in `cwd`, killing its whole process tree on timeout or abort. */
export function runVerificationCommand(input: VerificationCommandInput): Promise<OrchestrationVerificationCommandResult> {
  const now = input.now ?? Date.now;
  const started = now();
  return new Promise((resolveResult) => {
    let buffer = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError: string | null = null;
    const append = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > OUTPUT_BUFFER_BYTES) {
        buffer = buffer.subarray(buffer.length - OUTPUT_BUFFER_BYTES);
        truncated = true;
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(input.command, {
        cwd: input.cwd, env: input.env, shell: true, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveResult({
        name: input.name, required: input.required, exitCode: null, durationMs: 0, timedOut: false,
        outputTail: redactVerificationOutput(error instanceof Error ? error.message : String(error), input.secrets),
      });
      return;
    }
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: 'timeout' | 'abort') => {
      if (settled) return;
      if (why === 'timeout') timedOut = true; else aborted = true;
      void killVerificationTree(child).finally(() => {
        // A descendant that escaped the tree can keep the pipes open; do not wait on it forever.
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, KILL_GRACE_MS);
      });
    };
    const timer = setTimeout(() => stop('timeout'), input.timeoutMs);
    const onAbort = () => stop('abort');
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      input.signal?.removeEventListener('abort', onAbort);
      // Background jobs left in the POSIX group are reaped with it.
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already empty */ }
      }
      let text = buffer.toString('utf8');
      if (truncated) text = text.slice(text.indexOf('\n') + 1);
      if (spawnError) text += `\n${spawnError}`;
      if (timedOut) text += `\n[AhaStation] Timed out after ${input.timeoutMs} ms; the process tree was stopped.`;
      if (aborted) text += '\n[AhaStation] Stopped because AhaStation is shutting down.';
      const redacted = redactVerificationOutput(text, input.secrets).trimEnd();
      resolveResult({
        name: input.name, required: input.required,
        exitCode: timedOut || aborted ? null : code,
        durationMs: Math.max(0, now() - started), timedOut,
        outputTail: redacted.length > OUTPUT_TAIL_CHARS ? redacted.slice(-OUTPUT_TAIL_CHARS) : redacted,
      });
    };
    child.once('error', (error) => { spawnError = error.message; finish(null); });
    child.once('close', (code) => finish(code));
  });
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

/** Fails when any existing segment from `root` down to `rel` is a symbolic link (or junction). */
function assertNoLinkedSegments(root: string, rel: string, label: string): void {
  let current = root;
  for (const part of rel.split('/')) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch { return; }
    if (stat.isSymbolicLink()) throw new Error(`${label} path ${rel} goes through a symbolic link`);
  }
}

async function isIgnoredUntracked(cwd: string, rel: string): Promise<boolean> {
  const [ignored, tracked] = await Promise.all([
    runGitCommand(['check-ignore', '-q', '--no-index', '--', rel], { cwd, readOnly: true }),
    runGitCommand(['ls-files', '--error-unmatch', '--', rel], { cwd, readOnly: true }),
  ]);
  return ignored.exitCode === 0 && tracked.exitCode !== 0;
}

/**
 * Copies the person-configured local files (e.g. `.env.local`) from the main checkout into a
 * verification worktree. Each must be an ignored, untracked regular file in both places, and no
 * path segment on either side may be a link, so nothing outside either checkout is read or written.
 * Returns the copied files' values for output redaction.
 */
export async function copyIgnoredFiles(opts: { repoRootPath: string; worktreePath: string; paths: readonly string[] }): Promise<string[]> {
  const secrets: string[] = [];
  const repoReal = realpathSync(opts.repoRootPath);
  const treeReal = realpathSync(opts.worktreePath);
  for (const raw of opts.paths) {
    const rel = normalizeRelativePosixPath(raw);
    if (!rel) throw new Error(`Invalid copyIgnored path: ${raw}`);
    const source = join(repoReal, ...rel.split('/'));
    assertNoLinkedSegments(repoReal, rel, 'Source');
    let stat;
    try { stat = lstatSync(source); } catch { throw new Error(`copyIgnored file ${rel} does not exist in the main checkout`); }
    if (!stat.isFile()) throw new Error(`copyIgnored path ${rel} is not a regular file`);
    if (stat.size > MAX_COPY_BYTES) throw new Error(`copyIgnored file ${rel} is larger than ${MAX_COPY_BYTES} bytes`);
    if (!isInside(repoReal, realpathSync(source))) throw new Error(`copyIgnored file ${rel} resolves outside the repository`);
    if (!await isIgnoredUntracked(repoReal, rel)) throw new Error(`copyIgnored file ${rel} must be ignored and untracked in the main checkout`);
    // The snapshot is Worker-written: its .gitignore and directories are untrusted.
    assertNoLinkedSegments(treeReal, rel, 'Destination');
    if (!await isIgnoredUntracked(treeReal, rel)) throw new Error(`copyIgnored file ${rel} is not ignored, or is tracked, in the verified snapshot`);
    const parts = rel.split('/');
    let parent = treeReal;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      let existing;
      try { existing = lstatSync(parent); } catch { existing = null; }
      if (!existing) mkdirSync(parent, { mode: 0o700 });
      else if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error(`copyIgnored destination ${rel} has a non-directory parent`);
    }
    if (!isInside(treeReal, realpathSync(parent))) throw new Error(`copyIgnored destination ${rel} resolves outside the worktree`);
    const destination = join(parent, parts[parts.length - 1]!);
    copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    secrets.push(...envFileSecretValues(readFileSync(source, 'utf8')));
  }
  return secrets;
}
