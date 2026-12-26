// SQLite P2 bench: one durable session at 10 MB and 100 MB of streamed output (seed 0xA1A0).
// Records write time, the journal's peak queued bytes, main-thread event-loop delay while writing,
// and first-page / older-page / full-text read cost, so the two sizes can be compared.
// Run after build:electron:  node --import ./tests/register-electron-stub.mjs scripts/sqlite-p2-bench.mjs [--backpressure] [sizesMB...]
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { WorkerTimeline } from '../dist-electron/orchestration/worker-timeline.js';

const MiB = 1024 * 1024;
// Keep the original unbounded producer as a stress case. Opt in to simulate a pausable CLI.
const backpressure = process.argv.includes('--backpressure');
const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);

function seeded(seed = 0xA1A0) {
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  return (length) => {
    const parts = [];
    while (length > 0) {
      const line = `${next().toString(36)} ${next().toString(16)} build step ${next() % 9973} ok\n`;
      parts.push(line.slice(0, length));
      length -= line.length;
    }
    return parts.join('');
  };
}


async function run(totalMiB) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p2-bench-'));
  const profile = await openProfile(join(root, 'profile'));
  const journal = new TimelineJournal({ port: profile.history });
  const id = 'agent-session-00000000-0000-4000-8000-00000000b000';
  journal.session({ id, kind: 'direct', workstreamId: null, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: 'bench', createdAt: 1, updatedAt: 1, payload: null });
  const timeline = new WorkerTimeline({ workerHandle: id, cliId: 'codex', model: null, readOnly: false, history: journal.sink(id) });
  const text = seeded();
  const perItem = 128 * 1024;
  const fragment = 16 * 1024;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const started = performance.now();
  let written = 0;
  let turnNo = 0;
  // One oversized turn (80 items of 60 KB) sits in the middle of ordinary two-command turns.
  while (written < totalMiB * MiB) {
    turnNo += 1;
    const huge = turnNo === 5;
    timeline.beginTurn({ dispatchId: `d${turnNo}`, prompt: `turn ${turnNo}` });
    const items = huge ? 80 : 2;
    for (let i = 0; i < items; i += 1) {
      if (backpressure) await journal.writable();
      const itemId = `cmd-${i}`;
      timeline.apply({ type: 'item', item: { id: itemId, kind: 'command', command: `step ${i}`, status: 'running' } });
      const output = text(huge ? 60 * 1024 : perItem);
      for (let at = 0; at < output.length; at += fragment) {
        timeline.apply({ type: 'delta', id: itemId, kind: 'command', field: 'output', delta: output.slice(at, at + fragment) });
      }
      timeline.apply({ type: 'item', item: { id: itemId, kind: 'command', status: 'completed', exitCode: 0 } });
      written += output.length;
      // CLI output arrives over pipes: yield to I/O (and the storage worker's replies) per item.
      await new Promise((resolve) => setImmediate(resolve));
    }
    timeline.completeTurn({ status: 'completed' });
  }
  await journal.flush();
  const writeMs = performance.now() - started;
  delay.disable();
  const stats = journal.stats();

  const t0 = performance.now();
  const first = await profile.history.historyPage({ sessionId: id });
  const firstMs = performance.now() - t0;
  let before = first.turns[0].key;
  let pages = 1;
  let maxPageBytes = first.bytes;
  let maxPageMs = firstMs;
  let partialTurns = 0;
  for (let more = first.more; more;) {
    const t = performance.now();
    const page = await profile.history.historyPage({ sessionId: id, beforeTurn: before });
    maxPageMs = Math.max(maxPageMs, performance.now() - t);
    maxPageBytes = Math.max(maxPageBytes, page.bytes);
    partialTurns += page.turns.filter((turn) => turn.itemsBefore).length;
    pages += 1;
    more = page.more;
    before = page.turns[0].key;
  }
  const t1 = performance.now();
  const slice = await profile.history.historyText({ sessionId: id, turnKey: `d3#3`, itemId: 'cmd-0', field: 'output' });
  const textMs = performance.now() - t1;
  await journal.close();
  await profile.close();
  const dbBytes = statSync(join(root, 'profile', 'runtime.db')).size;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  return {
    ...(backpressure ? { pauses: stats.pauses } : {}),
    sizeMiB: totalMiB, turns: turnNo, writeMs: Math.round(writeMs), mbPerSec: +(written / MiB / (writeMs / 1000)).toFixed(1),
    peakPendingBytes: stats.peakPendingBytes, batches: stats.batches,
    eventLoopP99Ms: +(delay.percentile(99) / 1e6).toFixed(1), eventLoopMaxMs: +(delay.max / 1e6).toFixed(1),
    firstPage: { turns: first.turns.length, bytes: first.bytes, ms: +firstMs.toFixed(1) },
    pages, maxPageBytes, maxPageMs: +maxPageMs.toFixed(1), partialTurns,
    textSlice: { chars: slice.text.length, total: slice.total, ms: +textMs.toFixed(1) },
    runtimeDbMiB: +(dbBytes / MiB).toFixed(1),
  };
}

const results = [];
for (const size of sizes.length ? sizes : [10, 100]) results.push(await run(size));
console.log(JSON.stringify(results, null, 2));
const [small, large] = results;
if (small && large) {
  console.log(`first page: ${small.firstPage.bytes} B / ${small.firstPage.ms} ms at ${small.sizeMiB} MB vs ${large.firstPage.bytes} B / ${large.firstPage.ms} ms at ${large.sizeMiB} MB`);
}
for (const result of results) {
  if (result.firstPage.turns > 50 || result.maxPageBytes > 1.1 * MiB) {
    console.error(`FAIL: a page exceeded 50 turns / 1 MiB at ${result.sizeMiB} MB`);
    process.exitCode = 1;
  }
}
