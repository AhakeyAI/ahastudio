// Runtime logs, redaction, crash breadcrumbs and the redacted diagnostics bundle (P0 crash guard).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { appPaths } from '../dist-electron/app-paths.js';
import { REDACTED, redactText, redactValue, registerSecretProvider, serializeError, safeJson } from '../dist-electron/diagnostics/redaction.js';
import { RotatingFile, enforceDirectoryCapSync, rotatedSiblings } from '../dist-electron/diagnostics/rotating-file.js';
import { LOG_FILES, RuntimeLogger, mirrorConsole, runtimeLog, setRuntimeLogger } from '../dist-electron/diagnostics/runtime-logger.js';
import { CrashBreadcrumbs, RateLimiter, recordCrashBreadcrumb, setCrashBreadcrumbs } from '../dist-electron/diagnostics/crash-breadcrumbs.js';
import { collectSection, copyRedactedLogs, exportRuntimeDiagnostics, listCrashDumps } from '../dist-electron/diagnostics/runtime-diagnostics.js';
import { exportDiagnostics } from '../dist-electron/persistence/profile-startup.js';

function tempDir(t, prefix = 'aha-diag-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

const OPENAI_KEY = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
const GITHUB_TOKEN = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123';

test('per-run log, crash dump and breadcrumb paths live under <userData>/runtime/', () => {
  const userData = join(tmpdir(), 'aha-paths-check');
  const paths = appPaths(userData);
  const runtime = join(userData, 'runtime');
  for (const key of ['logs', 'crashDumps', 'breadcrumbs', 'gpuHealth']) {
    assert.ok(paths[key].startsWith(runtime + (process.platform === 'win32' ? '\\' : '/')), `${key} must be under runtime/`);
  }
  assert.equal(paths.breadcrumbs, join(paths.logs, 'crash-breadcrumbs.jsonl'));
  assert.deepEqual(LOG_FILES, { main: 'main.log', terminalDaemon: 'terminal-daemon.log', renderer: 'renderer-errors.log' });
});

test('redaction masks credential shapes and registered secrets but keeps ordinary numbers', () => {
  const text = [
    `Authorization: Bearer abcdefghijklmnop.qrstuvwx`,
    `OPENAI_API_KEY=${OPENAI_KEY}`,
    `push https://user:hunter22@example.com/repo.git`,
    `{"apiKey": "plain-value-123", "tokens": 1234}`,
    `token_count=4096 max_tokens: 8192`,
    `--api-key s3cr3tvalue`,
    `gh ${GITHUB_TOKEN}`,
  ].join('\n');
  const out = redactText(text);
  for (const secret of ['abcdefghijklmnop', OPENAI_KEY, 'hunter22', 'plain-value-123', 's3cr3tvalue', GITHUB_TOKEN]) {
    assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  }
  assert.match(out, /token_count=4096/);
  assert.match(out, /max_tokens: 8192/);
  assert.match(out, /"tokens": 1234/);
  assert.equal(redactText(out), out, 'redaction is idempotent');

  const custom = 'xfyun-secret-value-777';
  const unregister = registerSecretProvider(() => [custom, 'abc', null]);
  const broken = registerSecretProvider(() => { throw new Error('provider broke'); });
  try {
    assert.equal(redactText(`asr key ${custom} ok`), `asr key ${REDACTED} ok`);
    assert.equal(redactText('abc stays'), 'abc stays', 'short values are not treated as secrets');
  } finally {
    unregister();
    broken();
  }
  assert.ok(redactText(`asr key ${custom}`).includes(custom), 'unregistered providers stop masking');

  const value = redactValue({ nested: { password: 'p@ss', list: [`Bearer ${'x'.repeat(20)}`] }, count: 3 });
  assert.deepEqual(value, { nested: { password: REDACTED, list: [`Bearer ${REDACTED}`] }, count: 3 });

  const circular = { a: 1 };
  circular.self = circular;
  assert.match(safeJson(circular), /\[Circular\]/);
  const error = Object.assign(new Error('boom'), { code: 'EIO' });
  assert.deepEqual({ ...serializeError(error), stack: undefined }, { name: 'Error', message: 'boom', code: 'EIO', stack: undefined });
  assert.equal(serializeError('plain').message, 'plain');
});

test('rotating files keep at most maxFiles per stream and the directory under its cap', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'main.log');
  const sink = new RotatingFile({ file, maxFileBytes: 4096, maxFiles: 3, totalCapBytes: 64 * 1024 });
  const line = `${'x'.repeat(1000)}\n`;
  for (let i = 0; i < 20; i += 1) sink.appendSync(line);
  for (let i = 0; i < 10; i += 1) void sink.append(line);
  await sink.flush();
  assert.deepEqual(readdirSync(dir).sort(), ['main.log', 'main.log.1', 'main.log.2']);
  for (const name of readdirSync(dir)) assert.ok(statSync(join(dir, name)).size <= 4096, name);
  assert.deepEqual(rotatedSiblings(file).map((p) => p.slice(dir.length + 1)), ['main.log.2', 'main.log.1', 'main.log']);
  assert.equal(sink.failureCount, 0);

  // The shared cap removes rotated files of every stream first, oldest first.
  writeFileSync(join(dir, 'terminal-daemon.log.1'), 'y'.repeat(5000));
  writeFileSync(join(dir, 'notes.txt'), 'z'.repeat(50_000));
  enforceDirectoryCapSync(dir, 9000);
  const left = readdirSync(dir).sort();
  assert.ok(left.includes('main.log'), 'active files survive while rotated ones can be removed');
  assert.ok(left.includes('notes.txt'), 'files that are not logs are never touched');
  const logBytes = left.filter((name) => /\.log(\.\d+)?$/.test(name)).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
  assert.ok(logBytes <= 9000, `log bytes ${logBytes}`);

  // A sink that cannot write never throws.
  const blocked = new RotatingFile({ file: join(dir, 'notes.txt', 'nested.log') });
  assert.equal(blocked.appendSync('line\n'), false);
  await blocked.append('line\n');
  assert.equal(blocked.failureCount, 2);
});

test('runtime logger writes redacted, bounded lines; fatalSync lands before it returns', async (t) => {
  const dir = tempDir(t);
  const logger = new RuntimeLogger({ dir, fileName: 'main.log', now: () => Date.parse('2026-01-02T03:04:05.000Z'), maxLineChars: 300 });
  logger.info('boot', `starting with key ${OPENAI_KEY}`);
  logger.warn('multi', 'first\nsecond');
  logger.error('big', 'y'.repeat(1000));
  logger.debug('detail', 'with error', new Error('bad thing'));
  await logger.flush();
  let text = readFileSync(logger.file, 'utf8');
  assert.match(text, /^2026-01-02T03:04:05\.000Z INFO  \[\d+\] \[boot\] starting with key <redacted>$/m);
  assert.ok(!text.includes(OPENAI_KEY));
  assert.match(text, /first\n    second/);
  assert.match(text, /…\[truncated \d+ chars\]/);
  assert.match(text, /"message":"bad thing"/);

  logger.info('queued', 'buffered line');
  logger.fatalSync('crash', 'dying now');
  text = readFileSync(logger.file, 'utf8');
  assert.ok(text.indexOf('buffered line') < text.indexOf('dying now'), 'fatalSync flushes earlier lines first');
  assert.match(text, /FATAL \[\d+\] \[crash\] dying now/);

  // The process-wide router prefers the installed logger and never throws.
  setRuntimeLogger(logger);
  try {
    runtimeLog.warn('routed', 'through default logger');
    await logger.flush();
    assert.match(readFileSync(logger.file, 'utf8'), /\[routed\] through default logger/);
  } finally {
    setRuntimeLogger(null);
  }

  // A logger whose directory cannot be created reports failures instead of throwing.
  writeFileSync(join(dir, 'occupied'), 'file');
  const broken = new RuntimeLogger({ dir: join(dir, 'occupied'), fileName: 'main.log' });
  broken.error('x', 'y');
  broken.fatalSync('x', 'y');
  await broken.flush();
  assert.ok(broken.writeFailures >= 1);
});

test('runtime logger flush waits for an in-flight async drain write after the buffer is emptied', async (t) => {
  const dir = tempDir(t);
  const logger = new RuntimeLogger({ dir, fileName: 'main.log' });
  logger.info('shutdown', 'drained', { current: 'drained', currentMs: 0, completed: [] });
  // Advance past drain()'s initial microtask yield so takeBuffer() has already popped the line
  // into the async RotatingFile.append() call: a synchronous flushSync() alone would see an empty
  // buffer while the async write is still in-flight, whereas awaiting flush() guarantees disk landing.
  await Promise.resolve();
  logger.flushSync();
  await logger.flush();
  const text = readFileSync(logger.file, 'utf8');
  assert.equal((text.match(/\[shutdown\] drained/g) ?? []).length, 1);
});

test('mirrorConsole copies warnings and errors into the log once and restores the console', async (t) => {
  const dir = tempDir(t);
  const logger = new RuntimeLogger({ dir, fileName: 'main.log' });
  const seen = [];
  const target = { warn: (...args) => seen.push(['warn', ...args]), error: (...args) => seen.push(['error', ...args]) };
  const original = target.warn;
  const restore = mirrorConsole(logger, target);
  target.warn('careful', { token: 'abcdefghijkl' });
  target.error(new Error('kaput'));
  restore();
  assert.equal(target.warn, original);
  target.warn('after restore');
  await logger.flush();
  const text = readFileSync(logger.file, 'utf8');
  assert.equal(seen.length, 3, 'the original console still prints');
  assert.match(text, /WARN  \[\d+\] \[console\] careful \{"token":"<redacted>"\}/);
  assert.match(text, /ERROR \[\d+\] \[console\] Error: kaput/);
  assert.ok(!text.includes('after restore'));
});

test('crash breadcrumbs are redacted JSONL that survive rotation; the limiter reports suppressed events', async (t) => {
  const dir = tempDir(t);
  const trail = new CrashBreadcrumbs({ file: join(dir, 'crash-breadcrumbs.jsonl'), process: 'main', maxFileBytes: 4096, maxFiles: 2 });
  trail.record({ kind: 'uncaught-exception', severity: 'fatal', message: `boom ${OPENAI_KEY}`, detail: new Error(`stack ${GITHUB_TOKEN}`) }, { sync: true });
  const raw = readFileSync(trail.file, 'utf8');
  assert.ok(!raw.includes(OPENAI_KEY) && !raw.includes(GITHUB_TOKEN), raw);
  const [first] = trail.readRecent();
  assert.equal(first.kind, 'uncaught-exception');
  assert.equal(first.process, 'main');
  assert.equal(first.detail.name, 'Error');

  for (let i = 0; i < 40; i += 1) trail.record({ kind: 'renderer-error', severity: 'error', message: `entry ${i} ${'p'.repeat(200)}` });
  await trail.flush();
  writeFileSync(trail.file, readFileSync(trail.file, 'utf8') + '{"torn":\n');
  const recent = trail.readRecent(500);
  assert.ok(recent.length > 5);
  assert.match(recent.at(-1).message, /^entry 39 /, 'newest last, torn lines skipped');
  assert.ok(readdirSync(dir).length <= 2);

  setCrashBreadcrumbs(trail);
  try {
    recordCrashBreadcrumb({ kind: 'quit-timeout', severity: 'error', message: 'stuck in stop-platform' }, { sync: true });
    assert.equal(trail.readRecent(1)[0].kind, 'quit-timeout');
  } finally {
    setCrashBreadcrumbs(null);
  }
  assert.doesNotThrow(() => recordCrashBreadcrumb({ kind: 'x', severity: 'info', message: 'no trail installed' }));

  let now = 0;
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000, now: () => now });
  assert.deepEqual(limiter.take('k'), { allowed: true, suppressedSinceLast: 0 });
  assert.deepEqual(limiter.take('k'), { allowed: true, suppressedSinceLast: 0 });
  assert.equal(limiter.take('k').allowed, false);
  assert.equal(limiter.take('k').suppressedSinceLast, 2);
  assert.equal(limiter.take('other').allowed, true, 'keys are independent');
  now = 1500;
  assert.deepEqual(limiter.take('k'), { allowed: true, suppressedSinceLast: 2 });
});

test('runtime bundle: redacted summary and logs, crash dumps listed only, databases never copied', async (t) => {
  const root = tempDir(t);
  const logsDir = join(root, 'runtime', 'logs');
  const dumps = join(root, 'runtime', 'crash-dumps');
  mkdirSync(join(dumps, 'reports'), { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 'main.log'), `line one\nOPENAI_API_KEY=${OPENAI_KEY}\n`);
  writeFileSync(join(logsDir, 'main.log.1'), `older ${GITHUB_TOKEN}\n`);
  writeFileSync(join(logsDir, 'crash-breadcrumbs.jsonl'), `{"message":"Bearer abcdefghijklmnopqrst"}\n`);
  writeFileSync(join(logsDir, 'runtime.db'), 'SQLite format 3');
  writeFileSync(join(logsDir, 'runtime.db-wal'), 'wal');
  writeFileSync(join(logsDir, 'notes.txt'), 'not a log');
  writeFileSync(join(dumps, 'reports', 'abc.dmp'), 'MDMP');

  const destination = join(root, 'out');
  mkdirSync(destination);
  const now = () => Date.parse('2026-02-03T04:05:06.789Z');
  const summary = { app: { version: '0.1.0' }, settings: { apiKey: 'should-not-leak', note: `token=${OPENAI_KEY}` } };
  const result = await exportRuntimeDiagnostics({ destination, logsDir, crashDumpsDir: dumps, summary, secrets: ['custom-secret-xyz'], now });
  assert.match(result.dir, /ahastudio-diagnostics-20260203T040506Z$/);
  assert.deepEqual(walk(result.dir), ['crash-dumps.json', 'logs/crash-breadcrumbs.jsonl', 'logs/main.log', 'logs/main.log.1', 'summary.json']);
  const everything = walk(result.dir).map((name) => readFileSync(join(result.dir, name), 'utf8')).join('\n');
  for (const secret of [OPENAI_KEY, GITHUB_TOKEN, 'should-not-leak', 'abcdefghijklmnopqrst']) assert.ok(!everything.includes(secret), secret);
  assert.ok(!everything.includes('SQLite format 3'));
  const written = JSON.parse(readFileSync(result.summaryFile, 'utf8'));
  assert.equal(written.bundle.redacted, true);
  assert.equal(written.bundle.crashDumpCount, 1);
  assert.deepEqual(written.bundle.skipped.map((entry) => entry.name).sort(), ['runtime.db', 'runtime.db-wal']);
  const crashList = JSON.parse(readFileSync(join(result.dir, 'crash-dumps.json'), 'utf8'));
  assert.deepEqual(crashList.dumps.map((dump) => dump.path.replace(/\\/g, '/')), ['reports/abc.dmp']);
  assert.equal(result.crashDumps, 1);

  // A second export in the same second gets its own folder; nothing in runtime/ was changed.
  const again = await exportRuntimeDiagnostics({ destination, logsDir, summary: {}, now });
  assert.notEqual(again.dir, result.dir);
  assert.equal(readFileSync(join(logsDir, 'main.log'), 'utf8').includes(OPENAI_KEY), true, 'source logs are only read');

  // Large logs keep their newest tail.
  writeFileSync(join(logsDir, 'terminal-daemon.log'), `${'old line\n'.repeat(2000)}newest line\n`);
  const tailDir = join(root, 'tail');
  const copied = await copyRedactedLogs(logsDir, tailDir, [], 1024);
  assert.ok(copied.copied.includes('terminal-daemon.log'));
  const tail = readFileSync(join(tailDir, 'terminal-daemon.log'), 'utf8');
  assert.match(tail, /^\[earlier lines omitted: file was \d+ bytes\]\n/);
  assert.match(tail, /newest line\n$/);
  assert.deepEqual(await copyRedactedLogs(join(root, 'missing'), join(root, 'nowhere')), { copied: [], skipped: [] });
  assert.deepEqual(await listCrashDumps(join(root, 'missing')), []);
});

test('summary probes that throw or hang become errors instead of failing the export', async () => {
  assert.deepEqual(await collectSection(() => ({ ok: 1 })), { ok: 1 });
  assert.deepEqual(await collectSection(() => { throw new TypeError('probe broke'); }), { error: 'TypeError: probe broke' });
  const started = Date.now();
  assert.deepEqual(await collectSection(() => new Promise(() => {}), 50), { error: 'timed out after 50ms' });
  assert.ok(Date.now() - started < 2000);
});

test('startup recovery export also carries the redacted runtime logs', async (t) => {
  const root = tempDir(t);
  const profileRoot = join(root, 'profiles', 'default');
  const logsDir = join(root, 'runtime', 'logs');
  mkdirSync(profileRoot, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 'main.log'), `startup failed with ${OPENAI_KEY}\n`);
  const dir = await exportDiagnostics({ diagnostics: { profileRoot, backups: [] }, destination: root, runtimeLogs: { logsDir } });
  assert.deepEqual(walk(dir), ['diagnostics.json', 'logs/main.log']);
  assert.ok(!readFileSync(join(dir, 'logs', 'main.log'), 'utf8').includes(OPENAI_KEY));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'diagnostics.json'), 'utf8')).runtimeLogs, { copied: ['main.log'], skipped: [] });
  // Without runtimeLogs the export keeps its original layout.
  const plain = await exportDiagnostics({ diagnostics: { profileRoot, backups: [] }, destination: join(root, 'runtime') });
  assert.deepEqual(walk(plain), ['diagnostics.json']);
});

test('renderer reports are trimmed to the IPC caps and export toasts state the redaction promise', async (t) => {
  const dir = tempDir(t, 'aha-renderer-diag-');
  const emit = (name, rewrite = (s) => s) => {
    const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, rewrite(output), 'utf8');
    return pathToFileURL(file).href;
  };
  const { toastStore } = await import(emit('toast'));
  const diag = await import(emit('renderer-diagnostics', (s) => s.replace(`from './toast'`, `from './toast.mjs'`)));
  t.after(() => { for (const entry of toastStore.getSnapshot()) toastStore.dismiss(entry.id); });

  const long = new Error('m'.repeat(10_000));
  const report = diag.buildRendererErrorReport('b'.repeat(500), long, 'c'.repeat(40_000), 'u'.repeat(5000));
  assert.equal(report.boundaryId.length, diag.RENDERER_REPORT_LIMITS.boundaryId);
  assert.equal(report.message.length, diag.RENDERER_REPORT_LIMITS.message);
  assert.equal(report.componentStack.length, diag.RENDERER_REPORT_LIMITS.componentStack);
  assert.equal(report.url.length, diag.RENDERER_REPORT_LIMITS.url);
  assert.ok(report.stack.length <= diag.RENDERER_REPORT_LIMITS.stack);
  assert.deepEqual(diag.buildRendererErrorReport('', 'plain text'), { boundaryId: 'unknown', message: 'plain text' });
  assert.deepEqual(diag.buildRendererErrorReport('x', { code: 7 }), { boundaryId: 'x', message: '{"code":7}' });

  const calls = [];
  globalThis.window = {
    location: { href: 'app://index.html' },
    vibeMeet: {
      diagnostics: {
        reportRendererError: async (r) => { calls.push(r); return { ok: true, logged: true }; },
        exportBundle: async () => ({ ok: true, dir: 'C:/out/ahastudio-diagnostics-x' }),
        openLogsDir: async () => ({ ok: false, error: 'no shell' }),
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  const consoleError = console.error;
  console.error = () => {};
  try {
    diag.reportRendererError('workspace-main-stage', new Error('render failed'), '\n    at Stage');
  } finally {
    console.error = consoleError;
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].boundaryId, 'workspace-main-stage');
  assert.equal(calls[0].url, 'app://index.html');

  assert.equal(await diag.exportDiagnosticsBundle(), true);
  assert.ok(toastStore.getSnapshot().some((entry) => entry.kind === 'success' && entry.text.includes('已自动脱敏，不含 API Key 与数据库内容')));
  window.vibeMeet.diagnostics.exportBundle = async () => ({ ok: false, cancelled: true, error: '已取消' });
  const before = toastStore.getSnapshot().length;
  assert.equal(await diag.exportDiagnosticsBundle(), false);
  assert.equal(toastStore.getSnapshot().length, before, 'a cancelled export shows no error');
  assert.equal(await diag.openLogsDirectory(), false);
  assert.ok(toastStore.getSnapshot().some((entry) => entry.kind === 'error' && entry.text.includes('无法打开日志目录')));
});
