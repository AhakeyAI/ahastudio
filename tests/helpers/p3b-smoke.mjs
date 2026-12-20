import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { WorkstreamStore } from '../../dist-electron/workstream/workstream-store.js';
import { WorkstreamService } from '../../dist-electron/workstream/workstream-service.js';
import { RuntimeSwarms } from '../../dist-electron/workstream/runtime-swarms.js';

export const questions = [{ header: '方案', question: '选哪个方案？', context: '发布', multiSelect: false,
  options: [{ label: 'A', description: '先灰度' }, { label: 'B', description: '直接上线' }] }];

export async function runtime(root) {
  const dir = join(root, 'profile');
  const profile = await openProfile(dir);
  const db = profile.orchestration;
  const store = new WorkstreamStore({ db, rootDir: () => dir });
  try {
    await store.load({ orchestratorCwd: root, cliId: 'codex' });
    const service = new WorkstreamService({ store, endpointUrl: () => '', availableClis: () => ['codex'] });
    await service.recoverSpace();
    const mesh = new RuntimeSwarms({ store, ownerFor: () => store.getActiveWorkstreamId() });
    await mesh.hydrate();
    return { db, store, service, mesh, history: profile.history, async close() {
      try { await service.close(); } finally { store.close(); await profile.close(); }
    } };
  } catch (error) {
    await profile.close();
    throw error;
  }
}

export async function smoke(root, phase) {
  const rt = await runtime(root);
  const { store, service } = rt;
  try {
    if (phase === 'create') {
      const ws = store.createWorkstream({ title: 'P3B 重启', orchestratorCwd: root });
      store.setActiveWorkstream(ws.id);
      const task = service.tasks.createTask(ws.id, { title: '验证持久化' });
      store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'user', summary: '准备发布', taskId: task.id });
      service.askUser.enqueue(ws.id, { taskId: task.id, askedByAgentId: ws.orchestratorAgentId, questions });
      const result = await service.space.writeDoc({ workstreamId: ws.id, path: 'notes/plan.md', mime: 'text/markdown', actor: 'user', content: Buffer.from('草案') });
      assert.ok(result.ok);
      await service.space.addComment(ws.id, { docPath: result.doc.path, author: 'user', body: '请确认' });
      await store.flushDurable();
    } else {
      assert.equal(phase, 'read');
      const id = store.getActiveWorkstreamId();
      assert.equal(store.getWorkstream(id).title, 'P3B 重启');
      assert.equal(service.tasks.readTask(id, 'TASK-1').title, '验证持久化');
      const events = (await store.boardPage(id, {})).events;
      assert.deepEqual(events.map(event => event.seq), [1, 2, 3]);
      assert.equal(events[1].summary, '准备发布');
      const pending = service.askUser.listPending(id);
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0].questions, questions);
      const doc = await service.space.getDoc(id, 'notes/plan.md');
      assert.equal(doc.content.toString(), '草案');
      assert.equal(doc.doc.version, 1);
      assert.equal((await service.space.listComments(id))[0].body, '请确认');
    }
  } finally { await rt.close(); }
}
