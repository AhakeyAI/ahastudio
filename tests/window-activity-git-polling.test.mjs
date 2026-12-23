// Item #4 unit tests: shared document-activity source, GitDeliveryClient equality bailout &
// scoped subscriptions, and targeted visibility-aware Git delivery scheduler.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-git-poll-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, rewrite = (s) => s) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, rewrite(js), 'utf8');
  return pathToFileURL(file).href;
}

const docActivity = await import(emit('document-activity', (s) =>
  s.replace(/import\s+\{\s*useSyncExternalStore\s*\}\s+from\s+'react';/, 'const useSyncExternalStore = () => ({ visible: true, focused: true });'),
));
const deliveryClientUrl = emit('git-delivery-client');
const { GitDeliveryClient, gitScopeKey } = await import(deliveryClientUrl);
const schedulerMod = await import(emit('git-delivery-scheduler', (s) =>
  s.replace("'./git-delivery-client'", JSON.stringify(deliveryClientUrl)),
));

test('document-activity shares one visibilitychange/focus/blur listener set and cleans up when idle', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const docListeners = new Map();
  const winListeners = new Map();
  let visState = 'visible';
  let focused = true;
  let totalAdds = 0;

  const track = (map) => ({
    add: (type, cb) => {
      totalAdds += 1;
      const set = map.get(type) ?? new Set();
      set.add(cb);
      map.set(type, set);
    },
    remove: (type, cb) => {
      map.get(type)?.delete(cb);
    },
  });
  const docTrack = track(docListeners);
  const winTrack = track(winListeners);

  globalThis.document = {
    get visibilityState() { return visState; },
    hasFocus: () => focused,
    addEventListener: docTrack.add,
    removeEventListener: docTrack.remove,
  };
  globalThis.window = {
    addEventListener: winTrack.add,
    removeEventListener: winTrack.remove,
  };

  try {
    let activityCalls = 0;
    let returnCalls = 0;
    const offs = [];
    for (let i = 0; i < 6; i += 1) offs.push(docActivity.subscribeDocumentActivity(() => { activityCalls += 1; }));
    for (let i = 0; i < 4; i += 1) offs.push(docActivity.subscribeDocumentReturn(() => { returnCalls += 1; }));

    assert.equal(docActivity.isDocumentActivityBound(), true);
    assert.equal(docActivity.documentActivitySubscriberCount(), 10);
    assert.equal(totalAdds, 3, '10 subscribers share exactly 3 DOM listeners (visibilitychange, focus, blur)');

    const snap1 = docActivity.getDocumentActivity();
    assert.deepEqual(snap1, { visible: true, focused: true });

    // Blur flips focused to false without firing return listeners.
    focused = false;
    for (const cb of [...(winListeners.get('blur') ?? [])]) cb();
    assert.equal(activityCalls, 6);
    assert.equal(returnCalls, 0);
    assert.deepEqual(docActivity.getDocumentActivity(), { visible: true, focused: false });

    // Duplicate blur keeps snapshot identity and emits nothing.
    const snap2 = docActivity.getDocumentActivity();
    for (const cb of [...(winListeners.get('blur') ?? [])]) cb();
    assert.equal(docActivity.getDocumentActivity(), snap2);
    assert.equal(activityCalls, 6);

    // Hide window: visible -> false.
    visState = 'hidden';
    for (const cb of [...(docListeners.get('visibilitychange') ?? [])]) cb();
    assert.equal(activityCalls, 12);
    assert.equal(returnCalls, 0);

    // Return to visible: flips activity AND fires return listeners.
    visState = 'visible';
    for (const cb of [...(docListeners.get('visibilitychange') ?? [])]) cb();
    assert.equal(activityCalls, 18);
    assert.equal(returnCalls, 4);

    // Focus while already focused still fires return listeners (alt-tab / iframe return).
    focused = true;
    for (const cb of [...(winListeners.get('focus') ?? [])]) cb();
    assert.equal(returnCalls, 8);
    for (const cb of [...(winListeners.get('focus') ?? [])]) cb();
    assert.equal(returnCalls, 12);

    for (const off of offs) off();
    assert.equal(docActivity.isDocumentActivityBound(), false);
    assert.equal(docActivity.documentActivitySubscriberCount(), 0);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
    assert.equal(winListeners.get('focus')?.size ?? 0, 0);
    assert.equal(winListeners.get('blur')?.size ?? 0, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('GitDeliveryClient skips notifications on identical snapshots and isolates scope vs focus listeners', async () => {
  const prevWin = globalThis.window;
  const snapshots = new Map();
  const mkSnap = (id, pendingCount = 0) => ({
    readOnly: false,
    legacy: false,
    config: null,
    goal: 'local-commit',
    workstreamId: id,
    integration: null,
    integrationWritersLive: false,
    approvals: Array.from({ length: pendingCount }, (_, i) => ({ id: `ap_${i}` })),
    agents: [],
  });
  snapshots.set('ws1', mkSnap('ws1', 0));
  snapshots.set('ws2', mkSnap('ws2', 0));

  globalThis.window = {
    vibeMeet: {
      workstream: {
        // Return a fresh clone each call (like real Electron IPC) to verify structural equality bailout.
        gitDeliverySnapshot: async ({ workstreamId }) => ({
          ok: true,
          git: JSON.parse(JSON.stringify(snapshots.get(workstreamId))),
        }),
      },
    },
  };

  try {
    const client = new GitDeliveryClient();
    const s1 = { kind: 'workstream', id: 'ws1' };
    const s2 = { kind: 'workstream', id: 'ws2' };
    const counts = { all: 0, focus: 0, s1: 0, s2: 0 };
    const offs = [
      client.subscribe(() => { counts.all += 1; }),
      client.subscribeFocus(() => { counts.focus += 1; }),
      client.subscribeScope(s1, () => { counts.s1 += 1; }),
      client.subscribeScope(s2, () => { counts.s2 += 1; }),
    ];

    // Initial load notifies all + s1 only (never focus or s2).
    await client.refresh(s1);
    assert.deepEqual(counts, { all: 1, focus: 0, s1: 1, s2: 0 });

    // Second refresh returning an identical clone triggers ZERO notifications!
    await client.refresh(s1);
    assert.deepEqual(counts, { all: 1, focus: 0, s1: 1, s2: 0 });

    // Unrelated scope s2 updates -> wakes all + s2, never focus or s1.
    await client.refresh(s2);
    assert.deepEqual(counts, { all: 2, focus: 0, s1: 1, s2: 1 });

    // Changing s1's snapshot wakes all + s1 only.
    snapshots.set('ws1', mkSnap('ws1', 1));
    await client.refresh(s1);
    assert.deepEqual(counts, { all: 3, focus: 0, s1: 2, s2: 1 });

    // requestFocus / consumeFocus wakes focus + all only (never scope listeners).
    client.requestFocus(s1, '/repo/1');
    assert.deepEqual(counts, { all: 4, focus: 1, s1: 2, s2: 1 });
    client.consumeFocus(client.getFocus().nonce);
    assert.deepEqual(counts, { all: 5, focus: 2, s1: 2, s2: 1 });

    // retain evicts s2 and clears its fingerprint so a future load notifies cleanly.
    client.retain(new Set([gitScopeKey(s1)]));
    assert.deepEqual(counts, { all: 6, focus: 2, s1: 2, s2: 2 });
    await client.refresh(s2);
    assert.deepEqual(counts, { all: 7, focus: 2, s1: 2, s2: 3 });

    for (const off of offs) off();
  } finally {
    globalThis.window = prevWin;
  }
});

test('git-delivery-scheduler targets only dirty scopes, pauses while hidden, and adapts idle vs urgent cadence', () => {
  let clock = 10_000;
  let visible = true;
  let nextTimerId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  const refreshed = [];

  const scheduler = schedulerMod.createGitDeliveryScheduler({
    refresh: (scope) => { refreshed.push(gitScopeKey(scope)); },
    isVisible: () => visible,
    now: () => clock,
    setTimeoutFn: (fn, ms) => { const id = nextTimerId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { intervals.delete(id); },
  });

  const scopes = Array.from({ length: 6 }, (_, i) => ({ kind: 'workstream', id: `ws_${i}` }));
  scheduler.setScopes(scopes);

  // Initial load refreshes all 6 once and arms the idle 60s cadence.
  assert.equal(refreshed.length, 6);
  assert.equal(scheduler.currentPollMs(), schedulerMod.GIT_DELIVERY_IDLE_POLL_MS);
  assert.equal(intervals.size, 1);

  // 5 burst pushes for ws_2 coalesce into ONE targeted refresh of ws_2 only (NOT all 6!).
  refreshed.length = 0;
  for (let i = 0; i < 5; i += 1) scheduler.markDirty(scopes[2]);
  assert.equal(timeouts.size, 1);
  assert.equal(scheduler.pendingDirtyCount(), 1);
  const [debounceEntry] = [...timeouts.values()];
  assert.equal(debounceEntry.ms, schedulerMod.GIT_DELIVERY_PUSH_DEBOUNCE_MS);
  timeouts.clear();
  debounceEntry.fn();
  assert.deepEqual(refreshed, ['ws:ws_2'], 'only the dirty scope is refreshed');

  // Marking an untracked scope is ignored.
  refreshed.length = 0;
  scheduler.markDirty({ kind: 'workstream', id: 'ws_unknown' });
  assert.equal(timeouts.size, 0);

  // Hiding the window stops poll timers and defers dirty pushes with zero IPC while hidden.
  visible = false;
  scheduler.onVisibilityChange(false);
  assert.equal(intervals.size, 0, 'poll interval cleared while hidden');
  assert.equal(scheduler.currentPollMs(), null);
  scheduler.markDirty(scopes[4]);
  scheduler.markDirty(scopes[1]);
  assert.equal(timeouts.size, 0, 'no debounce timer while hidden');
  assert.equal(refreshed.length, 0, 'zero refreshes while hidden');
  assert.equal(scheduler.pendingDirtyCount(), 2);

  // Returning to visible within the 60s window flushes ONLY the 2 dirty scopes and resumes polling.
  clock += 10_000;
  visible = true;
  scheduler.onVisibilityChange(true);
  assert.deepEqual(refreshed.sort(), ['ws:ws_1', 'ws:ws_4']);
  assert.equal(scheduler.currentPollMs(), schedulerMod.GIT_DELIVERY_IDLE_POLL_MS);

  // Switching to urgent (expanded or pending approval) tightens cadence to 15s; if overdue (>=15s), catches up.
  refreshed.length = 0;
  clock += 16_000;
  scheduler.setUrgent(true);
  assert.equal(scheduler.currentPollMs(), schedulerMod.GIT_DELIVERY_ACTIVE_POLL_MS);
  assert.equal(refreshed.length, 6, 'catches up when becoming urgent after >15s');

  // Returning to visible after being hidden longer than the cadence does a full catch-up once.
  refreshed.length = 0;
  visible = false;
  scheduler.onVisibilityChange(false);
  clock += 30_000;
  visible = true;
  scheduler.onVisibilityChange(true);
  assert.equal(refreshed.length, 6);

  // hasUrgentGitDelivery classification.
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ approvals: [], agents: [], members: [], integration: null, integrationWritersLive: false }]), false);
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ approvals: [{ id: 'a1' }] }]), true);
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ integration: { paused: true } }]), true);
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ integrationWritersLive: true }]), true);
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ agents: [{ agentId: 'a1', handle: 'dev', pendingAction: { operationId: 'op1' }, integrationId: null }] }]), true);
  assert.equal(schedulerMod.hasUrgentGitDelivery([{ members: [{ memberId: 'm1', name: 'dev', pendingAction: { operationId: 'op2' }, integrationId: null }] }]), true);

  // Clearing scopes removes all timers.
  scheduler.setScopes([]);
  assert.equal(intervals.size, 0);
  assert.equal(scheduler.currentPollMs(), null);
  scheduler.dispose();
});
