import { parentPort } from 'node:worker_threads';
import { Profile } from './profile.js';
import type { AppCall } from './app-state.js';
import type { HistoryCall } from './runtime-sessions.js';
import type { OrchestrationCall } from './runtime-orchestration.js';
import { describeError } from './errors.js';

export type Command = { type: 'open'; directory: string; restoreFrom?: string; allowCreate?: boolean; expectedSnapshot?: Parameters<Profile['open']>[3] }
  | { type: 'application'; call: AppCall } | { type: 'runtime'; call: HistoryCall }
  | { type: 'orchestration'; call: OrchestrationCall }
  | { type: 'rollbackUpgrade'; directory: string } | { type: 'snapshot'; destination: string } | { type: 'snapshotReferences'; source: string }
  | { type: 'restoreReferences' } | { type: 'probe' } | { type: 'close' };
const profile = new Profile();
const port = parentPort;
if (!port) throw new Error('SQLite worker requires parentPort');

function execute(cmd: Command) {
  switch (cmd.type) {
    case 'open': return profile.open(cmd.directory, cmd.restoreFrom, cmd.allowCreate, cmd.expectedSnapshot);
    case 'rollbackUpgrade': return profile.rollbackUpgrade(cmd.directory);
    case 'snapshot': return profile.snapshot(cmd.destination);
    case 'snapshotReferences': return profile.snapshotReferences(cmd.source);
    case 'restoreReferences': return profile.restoreReferences();
    case 'application': return profile.application(cmd.call);
    case 'runtime': return profile.runtime(cmd.call);
    case 'orchestration': return profile.orchestrate(cmd.call);
    case 'probe': return profile.probe();
    case 'close': return profile.close();
  }
}

// Serialize even asynchronous backup requests with respect to close and subsequent writes.
let tail = Promise.resolve();
port.on('message', ({ id, cmd, sent }: { id: number; cmd: Command; sent?: number }) => {
  tail = tail.then(async () => {
    try {
      const waitMs = sent === undefined ? undefined : performance.now() - sent;
      const value = await execute(cmd);
      port.postMessage({ id, value, waitMs });
    } catch (err) {
      port.postMessage({ id, error: describeError(err) });
    } finally {
      if (cmd.type === 'close') port.close();
    }
  });
});
