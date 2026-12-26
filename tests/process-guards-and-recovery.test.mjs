// Process guards, window recovery, GPU fallback bookkeeping and the quit deadline (P0 crash guard).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_QUIT_TIMEOUT_MS, GPU_HEALTH_DEFAULTS, HangTracker, PhaseTracker, RecoveryBreaker,
  chooseSoftwareRendering, installProcessGuards, isBenignStreamError, readGpuHealth, recordGpuCrash,
  ShutdownTimeoutError, requireWithinDeadline, resolveQuitTimeoutMs, softwareRenderingActive, withDeadline,
} from '../dist-electron/diagnostics/process-guards.js';
import { createWindowRecovery } from '../dist-electron/diagnostics/window-recovery.js';
import { RateLimiter } from '../dist-electron/diagnostics/crash-breadcrumbs.js';
import { daemonLogDir } from '../dist-electron/terminal-daemon/entry.js';

function fakeLogger() {
  const lines = [];
  const at = (level) => (scope, message, detail) => lines.push({ level, scope, message, detail });
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), fatalSync: at('fatal') };
}

function fakeTrail() {
  const entries = [];
  return { entries, record: (input, options = {}) => entries.push({ ...input, sync: Boolean(options.sync) }) };
}

function guardTarget() {
  const target = new EventEmitter();
  target.stdout = new EventEmitter();
  target.stderr = new EventEmitter();
  return target;
}

test('benign PTY / pipe errors are logged and ignored; fatal errors are recorded synchronously then exit once', () => {
  assert.equal(isBenignStreamError(Object.assign(new Error('read EIO'), { code: 'EIO' })), true);
  assert.equal(isBenignStreamError(new Error('write EPIPE')), true);
  assert.equal(isBenignStreamError(new Error('EIO somewhere else')), false);
  assert.equal(isBenignStreamError(null), false);

  const logger = fakeLogger();
  const trail = fakeTrail();
  const target = guardTarget();
  const exits = [];
  const order = [];
  const guards = installProcessGuards({
    processName: 'main', logger, breadcrumbs: trail, target,
    exit: (code) => { exits.push(code); order.push('exit'); },
    beforeFatalExit: () => { order.push('cleanup'); throw new Error('cleanup broke'); },
    benignLimiter: new RateLimiter({ limit: 1, windowMs: 60_000 }),
  });

  target.emit('uncaughtException', Object.assign(new Error('read EIO'), { code: 'EIO' }));
  target.emit('uncaughtException', Object.assign(new Error('read EIO'), { code: 'EIO' }));
  target.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.deepEqual(exits, [], 'benign errors never end the process');
  assert.equal(logger.lines.filter((l) => l.level === 'warn').length, 2, 'per-source limiter caps the noise');

  target.emit('uncaughtException', new TypeError('real bug'));
  assert.deepEqual(exits, [1]);
  assert.equal(guards.exiting, true);
  assert.deepEqual(order, ['cleanup', 'exit'], 'cleanup runs before exit even when it throws');
  const fatal = trail.entries.find((e) => e.kind === 'uncaught-exception');
  assert.equal(fatal.severity, 'fatal');
  assert.equal(fatal.sync, true, 'the fatal breadcrumb is written before exit');
  assert.ok(logger.lines.some((l) => l.level === 'fatal' && l.message.includes('uncaught exception, exiting')));
  assert.ok(logger.lines.some((l) => l.level === 'fatal' && l.message === 'fatal cleanup failed'));

  target.emit('uncaughtException', new Error('second failure while exiting'));
  assert.deepEqual(exits, [1, 1]);
  assert.equal(trail.entries.filter((e) => e.kind === 'uncaught-exception').length, 1);

  guards.dispose();
  assert.equal(target.listenerCount('uncaughtException'), 0);
  assert.equal(target.listenerCount('unhandledRejection'), 0);
  assert.equal(target.stdout.listenerCount('error'), 0);
});

test('unhandled rejections are logged with a rate limit and never end the process', () => {
  const logger = fakeLogger();
  const trail = fakeTrail();
  const target = guardTarget();
  let now = 0;
  const exits = [];
  const guards = installProcessGuards({
    processName: 'terminal-daemon', logger, breadcrumbs: trail, target, exit: (code) => exits.push(code),
    rejectionLimiter: new RateLimiter({ limit: 2, windowMs: 1000, now: () => now }),
  });
  for (let i = 0; i < 5; i += 1) target.emit('unhandledRejection', new Error(`rejected ${i}`));
  assert.deepEqual(exits, []);
  assert.equal(trail.entries.length, 2);
  now = 2000;
  target.emit('unhandledRejection', 'plain reason');
  assert.equal(trail.entries.length, 3);
  assert.equal(trail.entries[2].suppressedSinceLast, 3);
  assert.equal(logger.lines.at(-1).detail.suppressedSinceLast, 3);
  guards.dispose();
});

test('recovery breaker, hang tracker, phase tracker and quit timeout parsing', () => {
  let now = 0;
  const breaker = new RecoveryBreaker({ maxAttempts: 2, windowMs: 60_000, now: () => now });
  assert.deepEqual([breaker.next(), breaker.next(), breaker.next()], ['auto', 'auto', 'ask']);
  now = 60_001;
  assert.equal(breaker.next(), 'auto', 'the window slides');
  breaker.reset();
  assert.deepEqual([breaker.next(), breaker.next()], ['auto', 'auto']);

  const hang = new HangTracker(() => now);
  assert.equal(hang.end(), null);
  assert.equal(hang.begin(), true);
  assert.equal(hang.begin(), false);
  now += 2500;
  assert.equal(hang.end(), 2500);

  const phases = new PhaseTracker(() => now);
  phases.enter('stop-state-ipc');
  now += 10;
  phases.enter('stop-platform');
  now += 5;
  assert.deepEqual(phases.snapshot(), { current: 'stop-platform', currentMs: 5, completed: [{ phase: 'stop-state-ipc', ms: 10 }] });

  assert.equal(DEFAULT_QUIT_TIMEOUT_MS, 15_000);
  assert.equal(resolveQuitTimeoutMs({}), 15_000);
  assert.equal(resolveQuitTimeoutMs({ AHA_QUIT_TIMEOUT_MS: '2500' }), 2500);
  assert.equal(resolveQuitTimeoutMs({ AHA_QUIT_TIMEOUT_MS: 'soon' }), 15_000);
  assert.equal(resolveQuitTimeoutMs({ AHA_QUIT_TIMEOUT_MS: '-1' }), 15_000);
  assert.equal(resolveQuitTimeoutMs({ AHA_QUIT_TIMEOUT_MS: '5' }), 100);
  assert.equal(resolveQuitTimeoutMs({ AHA_QUIT_TIMEOUT_MS: '99999999' }), 600_000);
});

test('withDeadline returns values and errors, or reports a timeout without waiting for stuck work', async () => {
  assert.deepEqual(await withDeadline(Promise.resolve(7), 1000, () => assert.fail('no timeout')), { timedOut: false, value: 7 });
  const failed = await withDeadline(Promise.reject(new Error('drain failed')), 1000, () => assert.fail('no timeout'));
  assert.equal(failed.timedOut, false);
  assert.equal(failed.error.message, 'drain failed');
  let fired = 0;
  const started = Date.now();
  const stuck = await withDeadline(new Promise(() => {}), 30, () => { fired += 1; });
  assert.deepEqual(stuck, { timedOut: true });
  assert.equal(fired, 1);
  assert.ok(Date.now() - started < 2000);
});

test('GPU health: repeated GPU crashes offer software rendering once; the choice expires', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-gpu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'runtime', 'gpu-health.json');
  assert.deepEqual(readGpuHealth(file), { version: 1, crashes: [] });
  const t0 = Date.parse('2026-03-01T00:00:00Z');
  assert.equal(recordGpuCrash(file, t0).repeated, false);
  assert.equal(recordGpuCrash(file, t0 + 1000).repeated, true);
  // Crashes outside the window do not count.
  const later = t0 + GPU_HEALTH_DEFAULTS.crashWindowMs + 5000;
  assert.equal(recordGpuCrash(file, later).repeated, false);
  assert.equal(readGpuHealth(file).crashes.length, 1);

  chooseSoftwareRendering(file, later);
  const chosen = readGpuHealth(file);
  assert.equal(softwareRenderingActive(chosen, later + 1), true);
  assert.equal(recordGpuCrash(file, later + 10).repeated, false);
  assert.equal(recordGpuCrash(file, later + 20).repeated, false, 'no prompt while software rendering is on');
  assert.equal(softwareRenderingActive(readGpuHealth(file), later + GPU_HEALTH_DEFAULTS.softwareRenderingTtlMs + 1), false);

  writeFileSync(file, '{ torn');
  assert.deepEqual(readGpuHealth(file), { version: 1, crashes: [] }, 'a corrupt record reads as empty');
});

function recoveryHarness(overrides = {}) {
  const logger = fakeLogger();
  const trail = fakeTrail();
  const calls = [];
  const asks = [];
  const scheduled = [];
  const answers = [...(overrides.answers ?? [])];
  let now = 0;
  let quitting = false;
  const recovery = createWindowRecovery({
    name: 'main-window',
    logger,
    breadcrumb: trail.record,
    reload: () => calls.push('reload'),
    ask: async (reason) => { asks.push(reason); return answers.shift() ?? 'quit'; },
    exportDiagnostics: async () => { calls.push('export'); if (overrides.exportFails) throw new Error('disk full'); },
    quit: () => calls.push('quit'),
    isQuitting: () => quitting,
    breaker: new RecoveryBreaker({ maxAttempts: 2, windowMs: 60_000, now: () => now }),
    hang: new HangTracker(() => now),
    failedLoadDelayMs: 250,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
  });
  return {
    recovery, logger, trail, calls, asks, scheduled,
    advance: (ms) => { now += ms; },
    setQuitting: (value) => { quitting = value; },
  };
}

test('a crashed renderer reloads twice automatically, then the person chooses (export keeps asking)', async () => {
  const h = recoveryHarness({ answers: ['export', 'reload'] });
  h.recovery.renderProcessGone({ reason: 'crashed', exitCode: -1 });
  h.recovery.renderProcessGone({ reason: 'oom' });
  assert.deepEqual(h.calls, ['reload', 'reload']);
  h.recovery.renderProcessGone({ reason: 'crashed' });
  h.recovery.renderProcessGone({ reason: 'crashed' });
  await h.recovery.idle();
  assert.equal(h.asks.length, 2, 'one prompt loop: export, then the same prompt again');
  assert.deepEqual(h.calls, ['reload', 'reload', 'export', 'reload']);
  const gone = h.trail.entries.filter((e) => e.kind === 'render-process-gone');
  assert.equal(gone.length, 4);
  assert.ok(gone.every((e) => e.sync && e.severity === 'error'));
  // The person's reload resets the budget.
  h.recovery.renderProcessGone({ reason: 'crashed' });
  assert.equal(h.calls.at(-1), 'reload');
  assert.equal(h.asks.length, 2);
});

test('quit from the recovery prompt, export failures, clean exits and shutdown never reload', async () => {
  const h = recoveryHarness({ answers: ['export', 'quit'], exportFails: true });
  for (let i = 0; i < 3; i += 1) h.recovery.renderProcessGone({ reason: 'crashed' });
  await h.recovery.idle();
  assert.deepEqual(h.calls, ['reload', 'reload', 'export', 'quit']);
  assert.ok(h.logger.lines.some((l) => l.message.includes('diagnostics export from recovery prompt failed')));

  const clean = recoveryHarness();
  clean.recovery.renderProcessGone({ reason: 'clean-exit', exitCode: 0 });
  assert.deepEqual(clean.calls, []);
  assert.equal(clean.trail.entries[0].severity, 'info');

  const quitting = recoveryHarness();
  quitting.setQuitting(true);
  quitting.recovery.renderProcessGone({ reason: 'crashed' });
  quitting.recovery.didFailLoad(-105, 'NAME_NOT_RESOLVED', 'app://index.html', true);
  assert.deepEqual(quitting.calls, []);
  assert.deepEqual(quitting.scheduled, []);
  assert.equal(quitting.trail.entries[0].detail.quitting, true);
});

test('hangs are measured; main-frame load failures reload after a delay; aborted and subframe loads are ignored', async () => {
  const h = recoveryHarness();
  h.recovery.unresponsive();
  h.recovery.unresponsive();
  h.advance(4200);
  h.recovery.responsive();
  h.recovery.responsive();
  assert.deepEqual(h.trail.entries.map((e) => e.kind), ['window-unresponsive', 'window-responsive']);
  assert.equal(h.trail.entries[1].detail.durationMs, 4200);

  h.recovery.didFailLoad(-3, 'ERR_ABORTED', 'app://index.html', true);
  h.recovery.didFailLoad(-6, 'FILE_NOT_FOUND', 'app://frame.html', false);
  assert.deepEqual(h.scheduled, []);
  h.recovery.didFailLoad(-6, 'FILE_NOT_FOUND', 'app://index.html', true);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0].ms, 250);
  assert.deepEqual(h.calls, [], 'the reload waits for its delay');
  h.scheduled[0].fn();
  await h.recovery.idle();
  assert.deepEqual(h.calls, ['reload']);

  // Disposing (window closed) cancels a pending reload and stops every later recovery.
  h.recovery.didFailLoad(-6, 'FILE_NOT_FOUND', 'app://index.html', true);
  h.recovery.dispose();
  assert.equal(h.scheduled[1].cancelled, true);
  h.recovery.renderProcessGone({ reason: 'crashed' });
  await h.recovery.idle();
  assert.deepEqual(h.calls, ['reload']);
});

test('the terminal daemon logs beside the other per-run logs under runtime/logs', () => {
  const runtime = resolve(tmpdir(), 'aha-ud', 'runtime');
  assert.equal(daemonLogDir(join(runtime, 'terminal-daemon'), {}), join(runtime, 'logs'));
  assert.equal(daemonLogDir(join(runtime, 'other'), {}), join(runtime, 'other', 'logs'));
  assert.equal(daemonLogDir(join(runtime, 'terminal-daemon'), { AHA_TERMINAL_DAEMON_LOG_DIR: join(runtime, 'x') }), join(runtime, 'x'));
});

test('requireWithinDeadline throws ShutdownTimeoutError after recording the miss, and passes values and errors through', async () => {
  let fired = 0;
  const options = { phase: () => 'close-profile', onTimeout: () => { fired += 1; } };
  await assert.rejects(
    requireWithinDeadline(new Promise(() => {}), 30, options),
    (error) => error instanceof ShutdownTimeoutError && error.code === 'SHUTDOWN_TIMEOUT'
      && error.phase === 'close-profile' && error.timeoutMs === 30 && /close-profile/.test(error.message),
  );
  assert.equal(fired, 1);
  assert.equal(await requireWithinDeadline(Promise.resolve(7), 1_000, options), 7);
  await assert.rejects(requireWithinDeadline(Promise.reject(new Error('close failed')), 1_000, options), /close failed/);
  assert.equal(fired, 1, 'only a missed deadline reports a timeout');
  // Work that fails after the deadline must not surface as an unhandled rejection.
  let rejectLate;
  const late = new Promise((_, reject) => { rejectLate = reject; });
  await assert.rejects(requireWithinDeadline(late, 20, options), ShutdownTimeoutError);
  rejectLate(new Error('late'));
  await new Promise((done) => setImmediate(done));
});

test('a signalled terminal daemon logs the signal instead of idle and mirrors console output into its log', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-daemon-signal-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const dataDir = join(root, 'terminal-daemon');
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'credential'), randomBytes(32).toString('hex'));
  const logs = join(root, 'logs');
  const preload = join(root, 'signal.cjs');
  // Windows has no real SIGTERM delivery; emitting the event runs the daemon's own handler on every platform.
  writeFileSync(preload, [
    "const { existsSync } = require('node:fs');",
    "const { join } = require('node:path');",
    'const dataDir = process.argv[process.argv.length - 1];',
    'const timer = setInterval(() => {',
    "  if (!existsSync(join(dataDir, 'daemon.json'))) return;",
    '  clearInterval(timer);',
    "  setTimeout(() => { console.warn('mirror probe from the daemon console'); process.emit('SIGTERM', 'SIGTERM'); }, 300);",
    '}, 25);',
    '',
  ].join('\n'));
  const electronPathTxt = resolve('node_modules/electron/path.txt');
  // CI installs the Electron binary on Windows only; entry.js is a plain Node script and never
  // loads native PTY bindings until a terminal is spawned, so Node itself runs it on every OS.
  const runtime = process.platform === 'win32' && existsSync(electronPathTxt)
    ? join(resolve('node_modules/electron/dist'), readFileSync(electronPathTxt, 'utf8').trim())
    : process.execPath;
  // No ConPTY warmup host (it could outlive the daemon) and a cwd outside the folder removed afterwards.
  const env = { ...process.env, AHA_TERMINAL_DAEMON_LOG_DIR: logs, AHA_DISABLE_CONPTY_WARMUP: '1' };
  if (runtime !== process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(runtime, ['--require', preload, resolve('dist-electron/terminal-daemon/entry.js'), dataDir], {
    env, cwd: tmpdir(), windowsHide: true, stdio: 'ignore',
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const code = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', done); });
  const log = readFileSync(join(logs, 'terminal-daemon.log'), 'utf8');
  assert.equal(code, 0, log);
  assert.match(log, /shutting down on SIGTERM/);
  assert.match(log, /exiting \(SIGTERM\), code 0/);
  assert.doesNotMatch(log, /exiting \(idle\)/);
  assert.match(log, /mirror probe from the daemon console/);
});
