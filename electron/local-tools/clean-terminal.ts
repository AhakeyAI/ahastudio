// Opens a separate system terminal window for the person to sign in, sign out or install a CLI.
// It is deliberately not an AhaStudio terminal: no project hooks, no Workstream / Swarm tokens, the
// home folder as its working folder, Windows AutoRun skipped, and nothing it prints passes through
// or is stored by the app.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TerminalRequest {
  /** The program to run, as the person would type it (an npm `.cmd` shim is fine); null opens a shell. */
  program: string | null;
  dependencyPath?: string;
  codexHome?: string;
  dshSettings?: Record<string, string>;
  args: readonly string[];
  /** One line shown before the program starts; plain text only. */
  note: string;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Folder for the short-lived launch script (machine-local, never in the Profile). */
  scriptDir: string;
}

export interface TerminalHost {
  platform: NodeJS.Platform;
  comspec: string;
  /** PowerShell for the Windows shell action, so official `irm … | iex` commands can be pasted. */
  powershell: string | null;
  /** Linux terminal emulators found on PATH, in preference order. */
  linuxTerminals: readonly { command: string; path: string }[];
  spawnImpl?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  now?: () => number;
}

export interface TerminalOpened {
  /** Resolves when the window closed (Windows and the Linux emulators that wait); null when unknown. */
  closed: Promise<void> | null;
}

const SAFE_ARG = /^[A-Za-z0-9._:/=-]+$/;
const UNSAFE_NOTE = /[&|<>^%"`$\\\r\n]/g;
const SCRIPT_MAX_AGE_MS = 24 * 60 * 60_000;

export const LINUX_TERMINALS = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'] as const;

function cleanNote(note: string): string {
  return note.replace(UNSAFE_NOTE, ' ').slice(0, 200);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function pruneScripts(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > SCRIPT_MAX_AGE_MS) rmSync(file, { force: true });
    } catch {
      // Another window may still be using it.
    }
  }
}

function waitForExit(child: ChildProcess, cleanup: () => void): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    child.once('exit', finish);
    child.once('error', finish);
  });
}

/** Starts the window and returns once it was launched; throws a person-readable reason otherwise. */
export function openCleanTerminal(request: TerminalRequest, host: TerminalHost): TerminalOpened {
  for (const arg of request.args) {
    if (!SAFE_ARG.test(arg)) throw new Error('终端参数不受支持');
  }
  const spawnImpl = host.spawnImpl ?? ((file, args, options) => spawn(file, [...args], options));
  const now = host.now ?? Date.now;
  mkdirSync(request.scriptDir, { recursive: true });
  pruneScripts(request.scriptDir, now());
  const stamp = `${now()}-${Math.random().toString(36).slice(2, 8)}`;
  const note = cleanNote(request.note);

  if (host.platform === 'win32') {
    const outer = host.comspec;
    const quoteCheck = (value: string) => {
      if (/["%]/.test(value)) throw new Error('程序路径包含不支持的字符（" 或 %），请在系统终端中手动运行。');
    };
    quoteCheck(request.scriptDir);
    let inner: string;
    let cleanup = () => {};
    const env: NodeJS.ProcessEnv = { ...request.env, AHASTUDIO_TERMINAL_NOTE: note };
    if (request.program) {
      // `call` expands % and ^ a second time, so those paths cannot be passed through safely.
      if (/[%^]/.test(request.program)) throw new Error('程序路径包含不支持的字符（% 或 ^），请在系统终端中手动运行。');
      // ASCII-only script; the program path travels in the environment so spaces, CJK and & are safe.
      env.AHASTUDIO_TERMINAL_PROGRAM = request.program;
      const script = join(request.scriptDir, `terminal-${stamp}.cmd`);
      const body = [
        '@echo off',
        'title AhaStudio',
        'echo %AHASTUDIO_TERMINAL_NOTE%',
        'echo.',
        // `call` so control returns here after an npm `.cmd` shim and the window stays open.
        `call "%AHASTUDIO_TERMINAL_PROGRAM%"${request.args.length ? ` ${request.args.join(' ')}` : ''}`,
        'echo.',
        'pause',
        '',
      ].join('\r\n');
      writeFileSync(script, body, 'utf8');
      cleanup = () => rmSync(script, { force: true });
      inner = `"${host.comspec}" /d /c "${script}"`;
    } else if (host.powershell) {
      quoteCheck(host.powershell);
      inner = `"${host.powershell}" -NoLogo -NoProfile -NoExit -Command "Write-Host $env:AHASTUDIO_TERMINAL_NOTE"`;
    } else {
      inner = `"${host.comspec}" /d /k echo %AHASTUDIO_TERMINAL_NOTE%`;
    }
    const child = spawnImpl(outer, ['/d', '/s', '/c', `"start "AhaStudio" /wait ${inner}"`], {
      cwd: request.home, env, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
    });
    return { closed: waitForExit(child, cleanup) };
  }

  const lines = ['#!/bin/sh', `cd ${shellQuote(request.home)} || exit 1`, `printf '%s\\n\\n' ${shellQuote(note)}`];
  if (request.program) {
    // macOS Terminal can already be running and won't inherit the launching process environment.
    if (host.platform === 'darwin' && request.codexHome !== undefined) lines.push('export CODEX_HOME=' + shellQuote(request.codexHome));
    if (request.dependencyPath) lines.push('export PATH=' + shellQuote(request.dependencyPath));
    if (request.dshSettings) for (const key of ['DSH_HOME', 'DSH_TUI_NO_DELEGATE']) {
      const value = request.dshSettings[key];
      lines.push(value === undefined ? 'unset ' + key : 'export ' + key + '=' + shellQuote(value));
    }
    lines.push([shellQuote(request.program), ...request.args].join(' '), 'echo', `printf '%s' ${shellQuote('按回车键关闭窗口')}`, 'read _');
  } else {
    lines.push('exec "${SHELL:-/bin/sh}" -i');
  }
  const script = join(request.scriptDir, `terminal-${stamp}${host.platform === 'darwin' ? '.command' : '.sh'}`);
  writeFileSync(script, `${lines.join('\n')}\n`, 'utf8');
  chmodSync(script, 0o700);

  if (host.platform === 'darwin') {
    // Terminal.app starts the script itself; the window's lifetime is not visible from here.
    const child = spawnImpl('open', ['-a', 'Terminal', script], { cwd: request.home, env: request.env, stdio: 'ignore' });
    child.once('error', () => {});
    return { closed: null };
  }

  const terminal = host.linuxTerminals[0];
  if (!terminal) {
    rmSync(script, { force: true });
    throw new Error('没有找到可用的终端程序（如 gnome-terminal、konsole 或 xterm）。');
  }
  const args = terminal.command === 'gnome-terminal' ? ['--wait', '--', '/bin/sh', script] : ['-e', '/bin/sh', script];
  const child = spawnImpl(terminal.path, args, { cwd: request.home, env: request.env, stdio: 'ignore' });
  return { closed: waitForExit(child, () => rmSync(script, { force: true })) };
}
