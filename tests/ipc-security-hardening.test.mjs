// IPC hardening: sender policies, strict argument schemas, the shutdown fence and the diagnostics channels.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ipcMain } from 'electron';
import { z } from 'zod';
import {
  appWindowSenderPolicy, createIpcGuard, fromTopFrame, handleAuthorized, isStateIpcStopping, mainWindowSenderPolicy,
  onAuthorized, senderIdOf, stopStateIpc,
} from '../dist-electron/ipc/validators.js';
import { IPC_CHANNELS, IPC_REJECTION_MESSAGES } from '../dist-electron/ipc/ipc-schemas.js';
import { registerDesktopIpc } from '../dist-electron/ipc/desktop.js';
import { registerDialogIpc } from '../dist-electron/ipc/dialog.js';
import { registerSettingsWindowIpc } from '../dist-electron/ipc/settings-window.js';
import { registerProfileBackupIpc } from '../dist-electron/ipc/profile-backup.js';
import { registerProfileSearchIpc } from '../dist-electron/ipc/profile-search.js';
import { registerDiagnosticsIpc } from '../dist-electron/ipc/diagnostics.js';
import { RateLimiter, setCrashBreadcrumbs } from '../dist-electron/diagnostics/crash-breadcrumbs.js';

const handlers = new Map();
const listeners = new Map();
ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
ipcMain.on = (channel, fn) => listeners.set(channel, fn);
ipcMain.removeHandler = (channel) => handlers.delete(channel);

const top = {};
/** An IPC event from webContents `id`; `subframe` sends from a nested frame of the same window. */
function sender(id, { subframe = false } = {}) {
  return { sender: { id, mainFrame: top }, senderFrame: subframe ? {} : top };
}
const person = sender(1);
const stranger = sender(2);
const nestedFrame = sender(1, { subframe: true });
const isPerson = (id) => id === 1;
const UNAUTHORIZED = IPC_REJECTION_MESSAGES.unauthorized;

test('sender helpers: ids, top frames and window policies', () => {
  assert.equal(senderIdOf(person), 1);
  assert.equal(senderIdOf({}), null);
  assert.equal(senderIdOf({ sender: { id: 1.5 } }), null);
  assert.equal(senderIdOf(null), null);
  assert.equal(fromTopFrame(person), true);
  assert.equal(fromTopFrame(nestedFrame), false);
  const main = mainWindowSenderPolicy(() => 1);
  assert.equal(main(person), true);
  assert.equal(main(stranger), false);
  assert.equal(main(nestedFrame), false);
  assert.equal(mainWindowSenderPolicy(() => null)(person), false, 'no main window, nobody is trusted');
  const app = appWindowSenderPolicy((id) => id === 1 || id === 3);
  assert.deepEqual([app(person), app(sender(3)), app(stranger), app(nestedFrame), app({})], [true, true, false, false, false]);
});

test('handleAuthorized refuses unknown senders and malformed arguments with the channel fallback shape', async () => {
  const seen = [];
  handleAuthorized('test:echo', {
    authorize: appWindowSenderPolicy(isPerson),
    args: z.tuple([z.string().max(5), z.boolean().optional()]),
    reject: (reason, error) => ({ refused: reason, error }),
    handler: (_event, text, flag) => { seen.push([text, flag]); return { echo: text }; },
  });
  const echo = handlers.get('test:echo');
  assert.deepEqual(await echo(stranger, 'hi'), { refused: 'unauthorized', error: UNAUTHORIZED });
  assert.deepEqual(await echo(nestedFrame, 'hi'), { refused: 'unauthorized', error: UNAUTHORIZED });
  for (const args of [[42], ['too long'], ['hi', true, 'extra'], []]) {
    assert.deepEqual(await echo(person, ...args), { refused: 'invalid', error: IPC_REJECTION_MESSAGES.invalid }, JSON.stringify(args));
  }
  assert.deepEqual(await echo(person, 'hi', undefined, undefined), { echo: 'hi' }, 'trailing undefined arguments are ignored');
  assert.deepEqual(seen, [['hi', undefined]]);

  handleAuthorized('test:throwing-policy', {
    authorize: () => { throw new Error('policy bug'); },
    args: z.tuple([]),
    reject: (reason) => reason,
    handler: () => 'ran',
  });
  assert.equal(await handlers.get('test:throwing-policy')(person), 'unauthorized', 'a throwing policy denies');

  const got = [];
  onAuthorized('test:notify', { authorize: appWindowSenderPolicy(isPerson), args: z.tuple([z.number()]), listener: (_e, n) => got.push(n) });
  listeners.get('test:notify')(stranger, 1);
  listeners.get('test:notify')(person, 'x');
  listeners.get('test:notify')(person, 2);
  assert.deepEqual(got, [2]);
});

test('every hardened channel has a strict tuple schema and a fallback in its original shape', () => {
  for (const [channel, spec] of Object.entries(IPC_CHANNELS)) {
    assert.equal(typeof spec.reject, 'function', channel);
    assert.equal(spec.args.safeParse(['__unexpected__', 1, 2, 3, 4]).success, false, `${channel} accepts extra arguments`);
  }
  assert.deepEqual(IPC_CHANNELS['app:info'].reject('unauthorized', UNAUTHORIZED), { name: '', version: '', electron: '', chrome: '', node: '', os: '' });
  assert.equal(IPC_CHANNELS['diagnostics:persistence-state'].reject('unauthorized', UNAUTHORIZED), null);
  assert.equal(IPC_CHANNELS['diagnostics:report-renderer-error'].args.safeParse([{ boundaryId: 'x', message: 'm', extra: 1 }]).success, false);
});

test('desktop, settings-window and dialog channels deny by default and keep their return shapes', async () => {
  registerDesktopIpc();
  assert.equal(await handlers.get('app:version')(person), '');
  assert.deepEqual(await handlers.get('clipboard:read')(person), { text: '', hasImage: false });
  assert.deepEqual(await handlers.get('settings:get-ui-preferences')(person), { handheldMode: 'auto' });
  assert.deepEqual(await handlers.get('theme:set-source')(person, 'dark'), { shouldUseDarkColors: false });
  assert.deepEqual(await handlers.get('settings:set-ui-preferences')(person, { handheldMode: 'desktop' }), { ok: false, error: UNAUTHORIZED });

  registerDesktopIpc({ authorize: appWindowSenderPolicy(isPerson) });
  assert.equal(await handlers.get('clipboard:write-text')(person, 42), undefined, 'invalid payloads are refused quietly');
  assert.deepEqual(await handlers.get('theme:set-source')(person, 'neon'), { shouldUseDarkColors: false });
  assert.deepEqual(await handlers.get('settings:set-ui-preferences')(person, 'x'.repeat(5000)), { ok: false, error: IPC_REJECTION_MESSAGES.invalid });

  registerSettingsWindowIpc();
  assert.deepEqual(await handlers.get('settings:open-window')(person), { ok: false, error: UNAUTHORIZED });
  assert.deepEqual(await handlers.get('settings:close-window')(person), { ok: false });

  registerDialogIpc({}, { authorize: () => false });
  assert.equal(await handlers.get('dialog:pick-cwd')(person), null);
  assert.deepEqual(await handlers.get('dialog:add-dropped-folder')(person, { path: 'C:/x' }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await handlers.get('dialog:list-dir')(person, { path: 'C:/x' }), { ok: false, error: '无效的路径' });
});

function backupDeps(calls) {
  return {
    isPersonSender: isPerson,
    create: async () => { calls.push('create'); return { id: 'g', createdAt: 1, complete: true, assets: 0, missing: [] }; },
    list: async () => { calls.push('list'); return []; },
    restoreExternal: async () => { calls.push('external'); return { scheduled: false }; },
    restore: async (id) => { calls.push(`restore:${id}`); return { scheduled: false }; },
    reviews: async () => { throw new Error('reviews failed'); },
    resolveReview: async (id, note) => { calls.push(['resolve', id, note]); },
  };
}

test('Profile backup IPC: person top frame only, strict ids, bounded notes, unchanged result shapes', async () => {
  const calls = [];
  const unregister = registerProfileBackupIpc(backupDeps(calls));
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  const id = '123e4567-e89b-12d3-a456-426614174000';
  const external = 'profile-backup:restore-external';
  for (const event of [stranger, nestedFrame, { sender: person.sender }, { ...person, senderFrame: null },
    { sender: { id: 1 }, senderFrame: top }, { sender: { id: 1 } }]) {
    assert.deepEqual(await call(external, event), { ok: false, error: 'permission_denied' });
  }
  for (const value of ['/backup', { allowIncomplete: true }, true, null, undefined]) {
    assert.deepEqual(await call(external, person, value), { ok: false, error: 'invalid_argument' });
  }
  assert.deepEqual(await call('profile-backup:list', stranger), { ok: false, error: 'permission_denied' });
  assert.deepEqual(await call('profile-backup:create', nestedFrame), { ok: false, error: 'permission_denied' });
  assert.deepEqual(await call('profile-backup:restore', person, 'C:/Windows/System32'), { ok: false, error: 'invalid_argument' });
  assert.deepEqual(await call('profile-backup:restore', person, id, 'extra'), { ok: false, error: 'invalid_argument' });
  assert.deepEqual(await call('profile-backup:list', person, 'unexpected'), { ok: false, error: 'invalid_argument' });
  assert.deepEqual(await call('delivery:resolve-review', person, 'bad\nid'), { ok: false, error: 'invalid_argument' });
  assert.deepEqual(calls, []);

  assert.deepEqual(await call('profile-backup:list', person), { ok: true, value: [] });
  assert.deepEqual(await call('profile-backup:restore', person, id), { ok: true, value: { scheduled: false } });
  assert.deepEqual(await call('delivery:resolve-review', person, 'outbox:1', 'n'.repeat(5000)), { ok: true, value: { resolved: true } });
  assert.deepEqual(await call('delivery:resolve-review', person, 'outbox:2'), { ok: true, value: { resolved: true } });
  assert.deepEqual(await call('delivery:reviews', person), { ok: false, error: 'reviews failed' });
  assert.equal(calls[2][2].length, 2000, 'notes are cut to 2000 characters');
  assert.equal(calls[3][2], null);
  assert.deepEqual(await call(external, person), { ok: true, value: { scheduled: false } });
  assert.equal(calls.at(-1), 'external');
  unregister();
  assert.equal(handlers.has('profile-backup:list'), false);
  assert.equal(handlers.has(external), false);
});

test('diagnostics IPC: rate-limited reports, bundle export outcomes, logs folder and persistence state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-diag-ipc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logged = [];
  const rendererLog = {
    debug() {}, info() {}, warn() {},
    error: (scope, message, detail) => logged.push({ scope, message, detail }),
    fatalSync() {},
  };
  const trail = [];
  setCrashBreadcrumbs({ record: (input) => trail.push(input) });
  t.after(() => setCrashBreadcrumbs(null));
  let exportOutcome = async () => ({ dir: join(root, 'ahastudio-diagnostics-x') });
  let openResult = '';
  const opened = [];
  let state = null;
  const logsDir = join(root, 'runtime', 'logs');
  registerDiagnosticsIpc({
    authorize: appWindowSenderPolicy(isPerson),
    rendererLog,
    exportBundle: (event) => exportOutcome(event),
    logsDir,
    persistenceState: () => state,
    openPath: async (path) => { opened.push(path); return openResult; },
    reportLimiter: new RateLimiter({ limit: 2, windowMs: 60_000 }),
  });
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);

  const report = { boundaryId: 'workspace-main-stage', name: 'TypeError', message: 'x is undefined', stack: 'at Stage', componentStack: 'in Stage', url: 'app://index.html' };
  assert.deepEqual(await call('diagnostics:report-renderer-error', stranger, report), { ok: false, error: UNAUTHORIZED });
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, { ...report, extra: true }), { ok: false, error: IPC_REJECTION_MESSAGES.invalid });
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, { ...report, message: 'm'.repeat(4001) }), { ok: false, error: IPC_REJECTION_MESSAGES.invalid });
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, report), { ok: true, logged: true });
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, report), { ok: true, logged: true });
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, report), { ok: true, logged: false }, 'a crash loop cannot flood the log');
  assert.deepEqual(await call('diagnostics:report-renderer-error', person, { ...report, boundaryId: 'workspace-sidebar' }), { ok: true, logged: true });
  assert.equal(logged.length, 3);
  assert.equal(logged[0].scope, 'boundary:workspace-main-stage');
  assert.equal(logged[0].detail.sender, 1);
  assert.equal(logged[0].detail.componentStack, 'in Stage');
  assert.deepEqual(trail.map((entry) => entry.kind), ['renderer-error', 'renderer-error', 'renderer-error']);
  assert.match(trail[0].message, /^\[workspace-main-stage\] TypeError: x is undefined$/);

  assert.deepEqual(await call('diagnostics:export-bundle', stranger), { ok: false, error: UNAUTHORIZED });
  assert.deepEqual(await call('diagnostics:export-bundle', person), { ok: true, dir: join(root, 'ahastudio-diagnostics-x') });
  exportOutcome = async () => null;
  assert.deepEqual(await call('diagnostics:export-bundle', person), { ok: false, cancelled: true, error: '已取消' });
  exportOutcome = async () => { throw new Error('disk full'); };
  assert.deepEqual(await call('diagnostics:export-bundle', person), { ok: false, error: 'disk full' });

  assert.deepEqual(await call('diagnostics:open-logs-dir', person), { ok: true, dir: logsDir });
  assert.equal(existsSync(logsDir), true, 'the folder exists before it is opened');
  openResult = 'no application associated';
  assert.deepEqual(await call('diagnostics:open-logs-dir', person), { ok: false, error: 'no application associated' });
  assert.deepEqual(await call('diagnostics:open-logs-dir', stranger), { ok: false, error: UNAUTHORIZED });
  assert.equal(opened.length, 2);

  assert.equal(await call('diagnostics:persistence-state', person), null);
  state = { at: 1, code: 'INTERNAL', message: 'SQLite worker exited (1)' };
  assert.deepEqual(await call('diagnostics:persistence-state', person), state);
  assert.equal(await call('diagnostics:persistence-state', stranger), null);
});

// Runs last: the shutdown fence is process-wide and cannot be lifted.
test('shutdown fence: writes are refused once stopping, reads keep working, accepted writes are awaited', async () => {
  const gate = Promise.withResolvers();
  let finished = false;
  handleAuthorized('test:slow-write', {
    authorize: () => true,
    args: z.tuple([]),
    write: true,
    reject: (reason, error) => ({ ok: false, reason, error }),
    handler: async () => { await gate.promise; finished = true; return { ok: true }; },
  });
  const accepted = handlers.get('test:slow-write')(person);
  const calls = [];
  const restoreGate = Promise.withResolvers();
  registerProfileBackupIpc({ ...backupDeps(calls), restoreExternal: () => restoreGate.promise });
  const acceptedRestore = handlers.get('profile-backup:restore-external')(person);
  let cleared = 0;
  registerProfileSearchIpc({ isPersonSender: isPerson, search: { query: async () => [], status: async () => ({}) }, clearModels: async () => { cleared += 1; } });
  const guard = createIpcGuard(() => true);
  guard.handle('settings:set-ui-preferences', async () => ({ ok: true }));

  let drained = false;
  const stopped = stopStateIpc().then(() => { drained = true; });
  assert.equal(isStateIpcStopping(), true);
  const closing = { ok: false, error: '应用正在退出' };
  assert.deepEqual(await handlers.get('test:slow-write')(person), { ok: false, reason: 'stopping', error: '应用正在退出' });
  assert.deepEqual(await handlers.get('profile-backup:create')(person), closing);
  assert.deepEqual(await handlers.get('profile-backup:restore-external')(person), closing);
  assert.deepEqual(await handlers.get('profile-backup:restore')(person, '123e4567-e89b-12d3-a456-426614174000'), closing);
  assert.deepEqual(await handlers.get('delivery:resolve-review')(person, 'outbox:1'), closing);
  assert.deepEqual(await handlers.get('profile-search:maintain')(person, 'clear-cache'), closing);
  assert.deepEqual(await handlers.get('settings:set-ui-preferences')(person, { handheldMode: 'desktop' }), closing);
  assert.deepEqual(await handlers.get('profile-backup:list')(person), { ok: true, value: [] }, 'reads still work');
  assert.deepEqual(await handlers.get('profile-search:maintain')(stranger, 'clear-cache'), { ok: false, error: 'permission_denied' });
  assert.deepEqual(calls, ['list']);
  assert.equal(cleared, 0);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(drained, false, 'shutdown waits for writes accepted before the fence');
  gate.resolve();
  await accepted;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'shutdown still awaits the accepted external restore');
  restoreGate.resolve({ scheduled: false });
  assert.deepEqual(await acceptedRestore, { ok: true, value: { scheduled: false } });
  await stopped;
  assert.equal(finished, true);
  assert.deepEqual(await accepted, { ok: true });
});
