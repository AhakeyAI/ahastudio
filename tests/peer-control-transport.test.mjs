import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import test from 'node:test';
import { CollaborationState } from '../dist-electron/collaboration/state.js';
import { createHash } from 'node:crypto';
import { applyPeerDispatch, discardProjectSupplements, peerSupplement, queuePeerDispatch } from '../dist-electron/collaboration/peer-dispatch-state.js';
import { PeerControlTransport } from '../dist-electron/collaboration/peer-control-transport.js';
import { validPeerEnvelope } from '../dist-electron/collaboration/protocol.js';
import { until } from './fixtures/collaboration-harness.mjs';

test('timeout reuses the original envelope and the receiver does not reapply a direct duplicate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-peer-control-unit-'));
  const devices = new Map();
  const mail = [];
  let dropAck = true;
  let applied = 0;
  let first;
  t.after(async () => {
    for (const peer of devices.values()) await peer.transport.close();
    await rm(root, { recursive: true, force: true });
  });
  async function setup(id) {
    const state = new CollaborationState(join(root, id + '.json'));
    await state.load();
    await state.updateDevice('fixture', item => item ?? { deviceId: id });
    const node = { state, listener: undefined, direct: true, generation: 1 };
    const peer = {
      getPeerPath: () => node.direct ? 'lan-direct' : 'hub-ws-relay',
      onPeerPathChange: () => () => {},
      onControl: listen => { node.listener = listen; return () => {}; },
      async sendControl(to, bytes) {
        const env = JSON.parse(Buffer.from(bytes).toString());
        if (id === 'a' && env.kind !== 'envelope.ack') first ??= env;
        if (id === 'b' && env.kind === 'envelope.ack' && dropAck) {
          dropAck = false;
          return;
        }
        devices.get(to).listener(id, bytes);
      },
    };
    node.transport = new PeerControlTransport(state, peer, () => ({
      key: 'fixture', accountScope: 'test-account', deviceId: id, generation: node.generation,
      acceptsPeer: other => other === (id === 'a' ? 'b' : 'a'),
      async sendMailbox(envelope) {
        mail.push(envelope);
        const cursor = mail.length;
        devices.get(envelope.toDeviceId).transport.receiveMailbox({ cursor, envelope });
      },
      async acknowledgeMailbox() {},
      async pollMailbox(after) { return { messages: [], cursor: after, hasMore: false }; },
    }), () => {}, 80);
    if (id === 'b') node.transport.onEnvelope(() => { applied++; return true; });
    devices.set(id, node);
    return node;
  }
  const a = await setup('a');
  const b = await setup('b');
  await a.transport.sendEnvelope('b', 'device', 'device.capabilities', { maxSlots: 1 });
  await until(() => a.transport.data?.peerOutbox.length === 0);
  assert.equal(applied, 1);
  assert.deepEqual(mail, [first]);
  assert.equal(validPeerEnvelope({ ...first, encryptedPayload: { v: 1, alg: 'chacha20-poly1305',
    keyId: 'key', nonce: 'aaaaaaaaaaaaaaaa', ct: 'aaaa' } }), false);
  await b.transport.close();
  const restarted = await setup('b');
  restarted.transport.receiveMailbox({ cursor: 3, envelope: first });
  restarted.transport.receiveMailbox({ cursor: 4, envelope: { ...first, seq: 3 } });
  restarted.transport.receiveMailbox({ cursor: 5, envelope: { ...first, seq: 2, accountScope: 'other' } });
  restarted.transport.receiveMailbox({ cursor: 6, envelope: { ...first, seq: 2, id: 'next' } });
  await until(() => applied === 2);
  assert.deepEqual(Object.values(restarted.transport.data.appliedSeq), [2]);
});

test('released history discards its task data and sequence cursors while keeping active and queued tasks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-peer-control-history-'));
  const state = new CollaborationState(join(root, 'state.json'));
  const key = 'fixture';
  let listen;
  const acknowledgements = [];
  const peer = {
    getPeerPath: () => 'lan-direct', onPeerPathChange: () => () => {},
    onControl: handle => { listen = handle; return () => {}; },
    async sendControl(to, bytes) { acknowledgements.push(JSON.parse(Buffer.from(bytes).toString())); },
  };
  const transport = new PeerControlTransport(state, peer, () => ({
    key, accountScope: 'test-account', deviceId: 'b', acceptsPeer: id => id === 'a',
  }), () => {});
  t.after(async () => { await transport.close(); await rm(root, { recursive: true, force: true }); });
  const task = (id, status, createdAt) => ({
    id, revision: 1, status, createdAt, attemptId: 'attempt', sourceDeviceId: 'a', targetDeviceId: 'b',
  });
  const queued = { scope: 'task:queued:attempt' };
  const archivedScope = 'task:old:attempt';
  const cursor = JSON.stringify(['a', archivedScope]);
  const tasks = Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['#' + i, task('#' + i, 'released', i + 3)]));
  await state.updateDevice(key, () => ({ deviceId: 'b', peerControl: {
    tasks: { ...tasks, active: task('active', 'running', 0), stopped: task('stopped', 'stopped', 0),
      old: task('old', 'released', 1), queued: task('queued', 'released', 2) },
    approvals: { oldApproval: { taskId: 'old' }, activeApproval: { taskId: 'active' } },
    commands: { oldReceipt: { entityId: 'oldApproval' }, activeReceipt: { entityId: 'activeApproval' } },
    nextSeq: { [cursor]: 3 }, appliedSeq: { [cursor]: 5 }, peerOutbox: [queued], capabilities: {},
  } }));
  await transport.transaction(() => {});
  assert.deepEqual(Object.keys(transport.data.tasks).filter(id => !id.startsWith('#')), ['active', 'stopped', 'queued']);
  assert.deepEqual(Object.keys(transport.data.approvals), ['activeApproval']);
  assert.deepEqual(Object.keys(transport.data.commands), ['activeReceipt']);
  assert.deepEqual(transport.data.nextSeq, {});
  assert.deepEqual(transport.data.appliedSeq, {});
  assert.deepEqual(transport.data.peerOutbox, [queued]);
  let reapplied = false;
  transport.onEnvelope(() => { reapplied = true; return true; });
  listen('a', Buffer.from(JSON.stringify({ v: 1, id: 'old-envelope', fromDeviceId: 'a', toDeviceId: 'b',
    accountScope: 'test-account', scope: archivedScope, seq: 1, sentAt: Date.now(), kind: 'dispatch.offer', payload: {} })));
  await until(() => acknowledgements.length === 1);
  assert.equal(reapplied, false);
  assert.deepEqual(transport.data.appliedSeq, {});
});

test('only explicit revocation removes undelivered envelopes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-peer-control-revoke-'));
  const state = new CollaborationState(join(root, 'state.json'));
  await state.updateDevice('fixture', () => ({ deviceId: 'a' }));
  const unavailable = new Set();
  const revoked = new Set();
  let generation;
  let pollCount = 0;
  const peer = {
    getPeerPath: () => 'hub-ws-relay', onPeerPathChange: () => () => {},
    onControl: () => () => {}, async sendControl() { throw new Error('unexpected'); },
  };
  const transport = new PeerControlTransport(state, peer, () => ({
    key: 'fixture', deviceId: 'a', accountScope: 'test-account', generation,
    acceptsPeer: id => !unavailable.has(id), isRevoked: id => revoked.has(id),
    async sendMailbox() { throw new Error('unavailable'); },
    async pollMailbox() { pollCount++; return { messages: [], hasMore: false }; },
  }), () => {});
  t.after(async () => { await transport.close(); await rm(root, { recursive: true, force: true }); });
  await transport.sendEnvelope('b', 'device', 'device.capabilities', {});
  await transport.sendEnvelope('c', 'device', 'device.capabilities', {});
  unavailable.add('b');
  unavailable.add('c');
  generation = 1;
  transport.kick();
  await until(() => pollCount > 0);
  assert.equal(transport.data.peerOutbox.length, 2);
  revoked.add('b');
  transport.kick();
  await until(() => transport.data?.peerOutbox.length === 1);
  assert.equal(transport.data.peerOutbox[0].toDeviceId, 'c');
});


for (const retireWithRevocation of [true, false]) {
  test('revocation during direct ACK wait preserves the control sequence (' +
    (retireWithRevocation ? 'atomic retirement' : 'send-time guard') + ')', async t => {
    const root = await mkdtemp(join(tmpdir(), 'aha-peer-supplement-'));
    const nodes = new Map();
    const direct = [];
    const mailbox = [];
    const attempted = Promise.withResolvers();
    let intercepted;
    let markerDelivery;
    const key = 'fixture';
    const task = { id: 'task', attemptId: 'attempt', revision: 1, sourceDeviceId: 'a', targetDeviceId: 'b',
      projectId: 'project', status: 'running', receivedAt: 1, pendingFollowups: [], dispatchMessages: [] };
    const supplement = { protocol: 2, action: 'task.control', requestId: 'supplement-one', payload: {
      taskId: task.id, attemptId: task.attemptId, operation: 'supplement', text: 'Must not reach B',
    } };
    t.after(async () => {
      await Promise.all([...nodes.values()].map(node => node.transport.close()));
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    });

    async function setup(id) {
      const state = new CollaborationState(join(root, id + '.json'));
      await state.updateDevice(key, () => ({ deviceId: id, projects: { project: { authorized: true } } }));
      const node = { state };
      const peer = {
        getPeerPath: () => 'lan-direct',
        onPeerPathChange: () => () => {},
        onControl: listen => { node.listen = listen; return () => {}; },
        async sendControl(to, bytes) {
          const envelope = JSON.parse(Buffer.from(bytes).toString());
          if (id === 'a') direct.push(envelope);
          if (id === 'a' && peerSupplement(envelope)) {
            intercepted = envelope;
            attempted.resolve();
            return;
          }
          if (id === 'a' && envelope.kind === 'dispatch.control' && !envelope.payload.command) {
            markerDelivery = () => nodes.get(to).listen(id, bytes);
            return;
          }
          nodes.get(to).listen(id, bytes);
        },
      };
      const transport = node.transport = new PeerControlTransport(state, peer, () => ({
        key, deviceId: id, accountScope: 'test-account', generation: 1,
        acceptsPeer: to => to !== id && nodes.has(to),
        canSend: envelope => !peerSupplement(envelope) || state.device(key).projects.project.authorized,
        async sendMailbox(envelope) {
          mailbox.push(envelope);
          // Keep the marker pending until the late ACK has been injected.
          if (envelope.kind === 'dispatch.control' && !envelope.payload.command) return;
          nodes.get(envelope.toDeviceId).transport.receiveMailbox({ cursor: mailbox.length, envelope });
        },
        async acknowledgeMailbox() {},
        async pollMailbox() { return { messages: [], hasMore: false }; },
      }), () => {}, 800);
      nodes.set(id, node);
      transport.onEnvelope(applyPeerDispatch);
      await transport.transaction(draft => { draft.tasks[task.id] = structuredClone(task); });
      return node;
    }

    const a = await setup('a');
    const b = await setup('b');
    await queuePeerDispatch(a.transport, supplement);
    await attempted.promise;
    await a.state.updateDevice(key, device => {
      device.projects.project.authorized = false;
      if (retireWithRevocation) discardProjectSupplements(device, task.projectId);
      return device;
    });
    a.transport.kick();
    await until(() => markerDelivery);
    const [marker] = a.transport.data.peerOutbox;
    assert.equal(marker.seq, intercepted.seq);
    assert.notEqual(marker.id, intercepted.id);
    assert.deepEqual(marker.payload, {});
    assert.equal(validPeerEnvelope(JSON.parse(JSON.stringify(marker))), true);

    const oldAck = {
      ...intercepted, fromDeviceId: 'b', toDeviceId: 'a', kind: 'envelope.ack',
      id: 'ack:' + createHash('sha256').update(intercepted.id).digest('hex'),
      payload: { ackId: intercepted.id, peerSeq: intercepted.seq },
    };
    a.listen('b', Buffer.from(JSON.stringify(oldAck)));
    await a.state.flush();
    assert.equal(a.transport.data.peerOutbox[0].id, marker.id);
    // Reauthorizing after retirement still leaves only the replacement on disk.
    await a.state.updateDevice(key, device => {
      device.projects.project.authorized = true;
      return device;
    });
    markerDelivery();
    markerDelivery();
    await until(() => a.transport.data.peerOutbox.length === 0);
    b.listen('a', Buffer.from(JSON.stringify(intercepted)));
    await queuePeerDispatch(a.transport, { ...supplement, requestId: 'stop-one',
      payload: { taskId: task.id, attemptId: task.attemptId, operation: 'stop' } });
    await until(() => b.transport.data.tasks.task.stopRequested && a.transport.data.peerOutbox.length === 0);
    assert.equal(b.state.device(key).projects.project.authorized, true);
    assert.deepEqual(b.transport.data.tasks.task.pendingFollowups, []);
    assert.deepEqual(direct.filter(peerSupplement), [intercepted]);
    assert.deepEqual(mailbox.filter(peerSupplement), []);
    assert.deepEqual(Object.values(b.transport.data.appliedSeq), [intercepted.seq + 1]);
  });
}
