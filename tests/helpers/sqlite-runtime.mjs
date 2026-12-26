import { mkdtempSync, rmSync } from 'node:fs';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableTimelines, TimelineJournal } from '../../dist-electron/agent-runtime/timeline-journal.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { WorkstreamStore } from '../../dist-electron/workstream/workstream-store.js';
import { RuntimeSwarms } from '../../dist-electron/workstream/runtime-swarms.js';

// Keep SQLite handles outside the repo: node:test executes per-test cleanup hooks FIFO.
const profiles = new Map();
after(async () => {
  for (const { profile, dir } of profiles.values()) {
    await profile.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
export async function runtimeProfile(root) {
  if (!profiles.has(root)) {
    const dir = mkdtempSync(join(tmpdir(), 'aha-runtime-'));
    profiles.set(root, { profile: await openProfile(dir), dir });
  }
  return profiles.get(root).profile;
}
export async function runtimeStore(_t, root) {
  const profile = await runtimeProfile(root);
  const store = new WorkstreamStore({ rootDir: () => root, db: profile.orchestration });
  await store.load({ orchestratorCwd: root, cliId: 'codex' });
  return store;
}
export async function runtimeTimelines(root) {
  const { profile: { history } } = profiles.get(root);
  const journal = new TimelineJournal({ port: history });
  const rows = await history.historySessions({ kind: 'workstream-agent', includeClosed: true });
  const timelineHistory = new DurableTimelines(journal, history, rows);
  return { journal, history, timelineHistory };
}
export function insertTestMember(store, ws, name) {
  const mesh = new RuntimeSwarms({ store, ownerFor: () => ws.id });
  const at = new Date().toISOString();
  mesh.insertSession({
    id: 'sw_x', mode: 'swarm', phase: 'executing', title: 'Team', objective: 'test', repoRootPath: ws.orchestratorCwd,
    targetBranch: 'main', channels: [], peerWakeCounts: {}, nextSeq: 1, coordinatorSessionId: null, coordinatorSeenSeq: 0,
    budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, createdAt: at, updatedAt: at,
  });
  mesh.insertMember({
    id: 'swm_x', swarmId: 'sw_x', name, roleKind: 'member', state: 'waiting', cliId: 'codex', model: null, effort: null,
    readOnly: true, workspaceMode: 'inherit', cwd: ws.orchestratorCwd, worktreePath: null, branch: null, ownsBranch: false,
    baseCommit: null, channels: [], brief: 'test', providerSessionId: null, lastSeenSeq: 0, pendingWakeSeqs: [],
    lastOutcomeUnknown: false, lastError: null, lastTurnText: null, turnCount: 0, postsThisTurn: 0, createdAt: at, updatedAt: at, killedAt: null,
  });
  return store.getAgent(ws.id, 'swm_x');
}
export async function runtimeMesh(t, root) {
  const store = await runtimeStore(t, root);
  const mesh = new RuntimeSwarms({ store, ownerFor: () => store.getDefaultWorkstreamId() });
  await mesh.hydrate();
  return { store, mesh };
}
