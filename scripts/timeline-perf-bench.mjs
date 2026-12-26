// Run after build:electron. Fixed synthetic load, no model, disk I/O or timers in measured sections.
// Optional positional path points to the baseline's compiled dist-electron directory.
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serialize } from 'node:v8';
import assert from 'node:assert/strict';

async function load(dir) {
  const moduleAt = name => import(pathToFileURL(resolve(dir, name + '.js')).href);
  const { WorkerTimeline, WorkerTimelinePatchCoalescer, LiveCommandOutputs } = await moduleAt('orchestration/worker-timeline');
  const { TimelineJournal } = await moduleAt('agent-runtime/timeline-journal');
  return { WorkerTimeline, WorkerTimelinePatchCoalescer, LiveCommandOutputs, TimelineJournal, snapshot: [], journal: [], wire: [] };
}
const options = { workerHandle: 'agent-session-00000000-0000-4000-8000-00000000b000', cliId: 'codex', model: null, readOnly: false, now: () => 1700000000000 };
const samples = times => {
  times.sort((a, b) => a - b);
  return { n: times.length, medianMs: +times[Math.floor(times.length / 2)].toFixed(3), p95Ms: +times[Math.ceil(times.length * .95) - 1].toFixed(3) };
};

// Alternate execution order to reduce drift from CPU frequency and other desktop activity.
async function measure(versions, run) {
  const times = versions.map(() => []);
  for (let i = -3; i < 21; i++) {
    for (let j = 0; j < versions.length; j++) {
      const at = i % 2 ? versions.length - j - 1 : j;
      const ms = await run(versions[at], at);
      if (i >= 0) times[at].push(ms);
    }
  }
  return times.map(samples);
}

async function snapshots(versions) {
  const timelines = versions.map(({ WorkerTimeline }) =>
    new WorkerTimeline({ ...options, history: { turn() {}, item() {}, text() {} } }));
  for (let i = 1; i <= 200; i++) {
    for (const timeline of timelines) {
      timeline.beginTurn({ dispatchId: 'd' + i, prompt: 'example' });
      for (let j = 0; j < 2; j++) timeline.apply({ type: 'item', item: {
        id: 'cmd' + j, kind: 'command', command: 'build', status: 'completed', exitCode: 0,
        output: (i + ' ' + j + ' ').padEnd(65536, 'a'),
      } });
      timeline.completeTurn({ status: 'completed' });
    }
    if (![10, 50, 100, 200].includes(i)) continue;
    const results = [];
    const times = await measure(versions, (_, at) => {
      const start = performance.now();
      results[at] = timelines[at].snapshot();
      return performance.now() - start;
    });
    for (const [at, snapshot] of results.entries()) {
      assert.deepEqual(snapshot, results[0]);
      versions[at].snapshot.push({ turns: i, returned: snapshot.turns.length, bytes: serialize(snapshot).length, ...times[at] });
    }
  }
}

async function stream({ WorkerTimeline, TimelineJournal, WorkerTimelinePatchCoalescer, LiveCommandOutputs }, fragment, batches = 0) {
  const journal = new TimelineJournal({ port: { writeHistory: async () => {} } });
  let wireBytes = 0, patches = 0, last;
  const coalescer = new WorkerTimelinePatchCoalescer(patch => {
    wireBytes += serialize(patch).length;
    patches++;
    last = patch;
  }, 40, LiveCommandOutputs && new LiveCommandOutputs());
  const timeline = new WorkerTimeline({ ...options, history: journal.sink(options.workerHandle),
    ...(batches ? { onPatch: change => coalescer.push(change) } : {}) });
  timeline.beginTurn({ dispatchId: 'd', prompt: 'hi' });
  timeline.apply({ type: 'item', item: { kind: 'command', command: 'build', id: 'cmd', status: 'running' } });
  const delta = 'build "a"\t中文\n'.repeat(2048).slice(0, fragment);
  const event = { type: 'delta', id: 'cmd', kind: 'command', field: 'output', delta };
  const count = 256 * 1024 / fragment;
  const start = performance.now();
  for (let i = 1; i <= count; i++) {
    timeline.apply(event);
    if (batches && i % (count / batches) === 0) coalescer.flush();
  }
  const ms = performance.now() - start;
  timeline.completeTurn({ status: 'completed' });
  if (batches) {
    coalescer.flush();
    assert.equal(patches, batches + 1);
    assert.deepEqual(last.turns[0].items[0], timeline.snapshot().turns[0].items[0]);
  }
  coalescer.dispose();
  await journal.close();
  return { ms, wireBytes, patches };
}

const current = await load('dist-electron');
const baseline = process.argv[2] ? await load(process.argv[2]) : undefined;
const versions = baseline ? [baseline, current] : [current];
await snapshots(versions);
for (const fragment of [256, 1024, 4096, 16384]) {
  const times = await measure(versions, async version => (await stream(version, fragment)).ms);
  versions.forEach((version, at) => version.journal.push({ fragment, ...times[at] }));
}
for (const version of versions) {
  for (const batches of [16, 64, 256]) {
    const { wireBytes, patches } = await stream(version, 1024, batches);
    version.wire.push({ batches, patches, wireBytes });
  }
}
console.log(JSON.stringify({ node: process.version, cpu: cpus()[0].model, totalCodeUnits: 262144, baseline, current }, null, 2));
