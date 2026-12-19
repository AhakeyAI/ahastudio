import { mkdtempSync, rmSync } from 'node:fs';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TimelineJournal } from '../../dist-electron/agent-runtime/timeline-journal.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';

// Conversations persist only in a Profile's runtime.db. Cleanup runs after every test in the file
// (per-test hooks run FIFO, before a test's own manager disposal would have finished writing).
const opened = [];
after(async () => {
  for (const { profile, dir, journals } of opened.splice(0)) {
    for (const journal of journals) await journal.close(1_000).catch(() => {});
    await profile.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

/**
 * A real Profile for AgentSessionManager restarts. Each `start()` returns what one app start
 * passes to the manager (`history` and `modelCache`); earlier journals are drained first, as
 * when the previous process exited after `dispose()`.
 */
export async function sessionHistory() {
  const dir = mkdtempSync(join(tmpdir(), 'aha-session-history-'));
  const profile = await openProfile(join(dir, 'profile'));
  const journals = [];
  opened.push({ profile, dir, journals });
  const drain = async () => { for (const journal of journals.splice(0)) await journal.close(); };
  return {
    profile,
    async start() {
      await drain();
      const journal = new TimelineJournal({ port: profile.history });
      journals.push(journal);
      const sessions = await profile.history.historySessions({ kind: 'direct' });
      return {
        history: { journal, port: profile.history, sessions },
        modelCache: {
          initial: await profile.appState.readModels(),
          save: (provider, models) => profile.appState.saveModels({ provider, models }),
        },
      };
    },
    /** Writes stored direct-session rows as an earlier build left them (payload is the saved session). */
    async seed(payloads, at = 1) {
      await drain();
      const journal = new TimelineJournal({ port: profile.history });
      for (const payload of payloads) {
        journal.session({
          id: payload.id, kind: 'direct', workstreamId: null, agentId: null, swarmId: null, cliId: 'codex',
          providerThreadId: payload.providerSessionId ?? null, createdAt: payload.createdAt ?? at, updatedAt: at, payload,
        });
      }
      await journal.close();
    },
  };
}
