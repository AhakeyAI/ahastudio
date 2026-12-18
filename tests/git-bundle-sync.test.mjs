import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubConnection, HubHttpError } from '../dist-electron/collaboration/connection.js';
import { CollaborationService } from '../dist-electron/collaboration/service.js';
import { flowPayload, FrameType } from '../dist-electron/collaboration/peer-data-channel.js';
import { GitBundleTransport, HUB_SEND_LIMIT } from '../dist-electron/collaboration/git-bundle-transport.js';
import { bundleDigest, bundleId, bundleResultRef, BundleLimitError, createGitBundle, hasBundleCommit, receiveGitBundle,
  HUB_BUNDLE_CHUNK, P2P_BUNDLE_LIMIT }
  from '../dist-electron/collaboration/git-bundle-sync.js';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

async function advance(repo, file, data) {
  await writeFile(join(repo, file), data);
  git(repo, 'add', file);
  git(repo, '-c', 'user.name=Bundle test', '-c', 'user.email=bundle@local.invalid', 'commit', '-qm', file);
  return git(repo, 'rev-parse', 'HEAD');
}

function bundleEnvelope(peer, kind, payload) {
  return { fromDeviceId: peer, scope: 'project:project', kind, payload };
}

test('concurrent transfers recheck the four slots after waiting for a direct connection', async () => {
  let count = 0;
  const transport = new GitBundleTransport({
    direct: () => false,
    async send() { count++; },
  });
  const jobs = Array.from({ length: 5 }, () => transport.transfer('B', '.', {
    projectId: 'project', bindingRevision: 1, purpose: 'base', want: 'a'.repeat(40),
  }, 'none'));
  try {
    await assert.rejects(Promise.race(jobs), /传输数已达上限/);
    assert.equal(count, 4);
  } finally {
    transport.close();
    await Promise.allSettled(jobs);
  }
});

test('a failed Hub burn still acknowledges the verified relay bundle to its sender', { timeout: 45_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-bundle-burn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo } = await createDispatchRepositories(root);
  const initialCommit = git(aRepo, 'rev-parse', 'HEAD');
  const want = await advance(aRepo, 'relay-result.txt', 'verified bundle\n');
  const stages = [];
  let uploaded;
  let burnCalls = 0;
  const sender = new GitBundleTransport({
    direct: () => false,
    send: async (_peer, _projectId, kind, payload) => receiver.accept(bundleEnvelope('A', kind, payload)),
    upload: async (_peer, _manifest, bytes, _signal, sent) => { uploaded = bytes; sent(bytes.length); },
  });
  const receiver = new GitBundleTransport({
    target: async () => ({ path: bRepo, mounted: true, identity: { provider: 'none', initialCommit, objectFormat: 'sha1' },
      current: () => true }),
    send: async (_peer, _projectId, kind, payload) => {
      stages.push(payload.stage);
      sender.accept(bundleEnvelope('B', kind, payload));
    },
    download: async () => uploaded,
    burn: async () => { burnCalls++; throw new HubHttpError(409); },
  });
  t.after(() => { sender.close(); receiver.close(); });

  assert.equal(await sender.transfer('B', aRepo, { projectId: 'project', bindingRevision: 1, purpose: 'base', want }, 'none'), true);
  assert.equal(await hasBundleCommit(bRepo, want), true);
  assert.equal(burnCalls, 1);
  assert.equal(sender.traffic.relayBytes, uploaded.length);
  assert.equal(sender.traffic.directBytes, 0);
  assert.deepEqual(stages, ['have', 'applied']);
});

test('relay refuses local sends above 4 MiB but accepts a legacy 5 MiB bundle', { timeout: 45000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-legacy-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo } = await createDispatchRepositories(root);
  const initialCommit = git(aRepo, 'rev-parse', 'HEAD');
  const want = await advance(aRepo, 'legacy.bin', randomBytes(5 * 1024 * 1024));
  const spec = { projectId: 'project', bindingRevision: 1, purpose: 'base', want };
  const sender = new GitBundleTransport({
    direct: () => false,
    send: async (_peer, _project, _kind, { id }) =>
      sender.accept(bundleEnvelope('B', 'git.sync.ack', { id, stage: 'have', have: [initialCommit] })),
    upload: () => assert.fail('oversized relay upload'),
  });
  await assert.rejects(sender.transfer('B', aRepo, spec, 'none'), /4 MiB/);
  assert.equal(sender.traffic.relayBytes, 0);
  assert.equal(sender.traffic.originFallback, 0);
  const id = bundleId();
  const bytes = await createGitBundle(aRepo, id, want, [initialCommit], 16 * 1024 * 1024);
  const done = Promise.withResolvers();
  const receiver = new GitBundleTransport({
    target: async () => ({ path: bRepo, mounted: true, identity: { provider: 'none', initialCommit, objectFormat: 'sha1' },
      current: () => true }),
    download: async () => bytes, burn: async () => {},
    send: async (_peer, _project, _kind, payload) => done.resolve(payload.stage),
  });
  t.after(() => { sender.close(); receiver.close(); });
  receiver.accept(bundleEnvelope('A', 'git.sync.manifest', {
    ...spec, id, route: 'relay', byteLength: bytes.length, sha256: bundleDigest(bytes),
  }));
  assert.equal(await done.promise, 'applied');
  assert.equal(await hasBundleCommit(bRepo, want), true);
});

test('a local bundle over the direct limit never negotiates or uploads a relay bundle', { timeout: 45_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-bundle-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo } = await createDispatchRepositories(root);
  const want = await advance(aRepo, 'oversize.bin', randomBytes(P2P_BUNDLE_LIMIT + 64 * 1024));
  const messages = [];
  let uploads = 0;
  const transport = new GitBundleTransport({
    direct: () => true,
    send: async (peer, _projectId, kind, payload) => {
      messages.push(kind);
      transport.accept(bundleEnvelope(peer, 'git.sync.ack', { id: payload.id, stage: 'have', have: [] }));
    },
    upload: async () => { uploads++; },
  });
  t.after(() => transport.close());

  await assert.rejects(transport.transfer('B', aRepo, { projectId: 'project', bindingRevision: 1, purpose: 'base', want }, 'none'),
    /直连 32 MiB 上限/);
  assert.deepEqual(messages, ['git.sync.negotiate']);
  assert.equal(uploads, 0);
  assert.equal(git(aRepo, 'for-each-ref', 'refs/aha/collaboration/bundle'), '');
});

test('exact Git result bundle limits, transport counters and origin fallback', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-exact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo } = await createDispatchRepositories(root);
  git(aRepo, 'config', 'pack.compression', '0');
  git(aRepo, 'config', 'core.compression', '0');
  const base = git(aRepo, 'rev-parse', 'HEAD');
  const make = async target => {
    let length = target - 1024;
    for (let i = 0; i < 6; i++) {
      git(aRepo, 'checkout', '-q', '--detach', base);
      const want = await advance(aRepo, 'data.bin', Buffer.alloc(length, 1));
      const bytes = await createGitBundle(aRepo, bundleId(), want, [base], target + 8192);
      if (bytes.length === target) return { projectId: 'project', taskId: 't', attemptId: 'a',
        bindingRevision: 1, purpose: 'result', base, want };
      length += target - bytes.length;
    }
    assert.fail('could not construct exact bundle');
  };
  let direct = false;
  let uploads = 0;
  let transmitted = 0;
  const transport = new GitBundleTransport({
    direct: () => direct,
    async send(peer, project, kind, { id }) {
      const ack = stage => transport.accept(bundleEnvelope(peer, 'git.sync.ack', { id, stage }));
      if (kind === 'git.sync.negotiate') ack('have');
      else { if (direct) ack('ready'); ack('applied'); }
    },
    async connect() {
      let frame;
      let count = 0;
      return {
        onFrame(fn) { frame = fn; return () => {}; }, onAvailability: () => () => {}, close() {},
        async send({ payload }) {
          count += payload.length;
          transmitted += payload.length;
          frame({ frameType: FrameType.ACK_FLOW, payload: flowPayload(BigInt(count)) });
        },
      };
    },
    async upload(peer, manifest, bytes, signal, sent) { uploads += bytes.length; sent(bytes.length); },
  });
  t.after(() => transport.close());
  const send = (spec, provider = 'none') => transport.transfer('B', aRepo, spec, provider);
  assert.equal(await send(await make(HUB_SEND_LIMIT)), true);
  await assert.rejects(send(await make(HUB_SEND_LIMIT + 1)), /4 MiB/);
  assert.equal(uploads, HUB_SEND_LIMIT);
  direct = true;
  assert.equal(await send(await make(P2P_BUNDLE_LIMIT)), true);
  assert.equal(transmitted, P2P_BUNDLE_LIMIT);
  const oversized = await make(P2P_BUNDLE_LIMIT + 1);
  for (direct of [true, false]) {
    await assert.rejects(send(oversized), e => e instanceof BundleLimitError && e.directExceeded);
    assert.equal(await send(oversized, 'github'), false);
  }
  assert.equal(transport.traffic.originFallback, 2);
  assert.equal(transport.traffic.directBytes, transmitted);
  assert.equal(transport.traffic.relayBytes, uploads);
  t.diagnostic(JSON.stringify(transport.traffic));
});

function hubFixture() {
  const requests = [];
  const firstChunk = Promise.withResolvers();
  const connection = new HubConnection({
    url: 'http://localhost', deviceId: 'A', token: 'fixture',
    fetch: async (url, { method, signal }) => {
      const path = new URL(url).pathname;
      requests.push({ method, path, signal });
      if (!path.includes('/chunks/')) return new Response('{}');
      firstChunk.resolve(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const link = { gitBundle: true, current: () => true, generation: 1, signal: new AbortController().signal };
  const service = { bundleLink: () => ({ connection, link }) };
  const manifest = { id: bundleId(), projectId: 'project', bindingRevision: 1, purpose: 'base', route: 'relay',
    want: '1'.repeat(40), sha256: '2'.repeat(64), byteLength: HUB_BUNDLE_CHUNK * 2 };
  return { requests, firstChunk: firstChunk.promise, service, manifest };
}

test('aborting a Hub upload cancels the in-flight PUT and skips the remaining chunk and completion', { timeout: 5_000 }, async () => {
  const { requests, firstChunk, service, manifest } = hubFixture();
  const operation = new AbortController();
  const outcome = assert.rejects(CollaborationService.prototype.uploadBundle.call(
    service, 'B', manifest, Buffer.alloc(manifest.byteLength), operation.signal), /release requested/);
  const httpSignal = await firstChunk;
  operation.abort(new Error('release requested'));
  await outcome;
  assert.equal(httpSignal.aborted, true);
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(requests.map(request => request.method), ['POST', 'PUT']);
  assert.ok(requests[1].path.endsWith('/chunks/0'));
});

for (const cancel of ['revokes the target', 'closes the transport']) {
  test('a Hub download aborts its first GET when the receiver ' + cancel, { timeout: 5_000 }, async t => {
    const { requests, firstChunk, service, manifest } = hubFixture();
    let authorized = true;
    const acknowledgement = Promise.withResolvers();
    const transport = new GitBundleTransport({
      target: async () => ({ path: 'unused', mounted: false,
        identity: { provider: 'none' }, current: () => authorized }),
      download: (bundle, signal) => CollaborationService.prototype.downloadBundle.call(service, bundle, signal),
      send: async (_peer, _projectId, _kind, payload) => acknowledgement.resolve(payload.stage),
    });
    t.after(() => transport.close());

    transport.accept(bundleEnvelope('B', 'git.sync.manifest', manifest));
    const httpSignal = await firstChunk;
    if (cancel === 'revokes the target') {
      authorized = false;
    } else {
      transport.close();
    }
    assert.equal(await acknowledgement.promise, 'failed');
    assert.equal(httpSignal.aborted, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.ok(requests[0].path.endsWith('/chunks/0'));
  });
}

test('Git bundles validate SHA-256, ancestry and size, and clean up transient pack files and refs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-bundle-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo } = await createDispatchRepositories(root);
  const initialCommit = git(aRepo, 'rev-parse', 'HEAD');
  git(aRepo, 'checkout', '-qb', 'divergent');
  const other = await advance(aRepo, 'other.txt', 'divergent');
  git(aRepo, 'checkout', '-q', 'main');
  const want = await advance(aRepo, 'bundle.bin', randomBytes(400_000));
  const identity = { provider: 'none', initialCommit, objectFormat: 'sha1' };
  const id = bundleId();
  const before = (await readdir(tmpdir())).filter(path => /^aha-bundle-send-|^\.aha-bundle-import-/.test(path));
  await assert.rejects(createGitBundle(aRepo, id, want, [initialCommit], 128), BundleLimitError);
  const bytes = await createGitBundle(aRepo, id, want, [initialCommit], 1024 * 1024);
  const header = bytes.subarray(0, bytes.indexOf('\n\n')).toString('utf8');
  assert.ok(header.split('\n').some(line => line.startsWith('-' + initialCommit + ' ')));
  const manifest = { id, want, purpose: 'result', taskId: 'task', attemptId: 'attempt', bindingRevision: 1,
    base: initialCommit, route: 'direct', byteLength: bytes.length, sha256: bundleDigest(bytes) };
  assert.equal(git(aRepo, 'for-each-ref', 'refs/aha/collaboration/bundle'), '');
  await assert.rejects(receiveGitBundle(bytes, { ...manifest, sha256: 'a'.repeat(64) }, identity, bRepo, true, () => true), /SHA-256/);
  await assert.rejects(receiveGitBundle(bytes, { ...manifest, base: other }, identity, bRepo, true, () => true), /祖先/);
  await assert.rejects(receiveGitBundle(bytes, manifest, identity, bRepo, true, () => false), /授权/);
  assert.equal(await hasBundleCommit(bRepo, want), false);
  let authorizedChecks = 0;
  await assert.rejects(receiveGitBundle(bytes, manifest, identity, bRepo, true, () => ++authorizedChecks === 1), /授权/);
  assert.equal(git(bRepo, 'for-each-ref', bundleResultRef(manifest.taskId)), '');
  await receiveGitBundle(bytes, manifest, identity, bRepo, true, () => true);
  assert.equal(await hasBundleCommit(bRepo, want), true);
  assert.deepEqual((await readdir(tmpdir())).filter(path => /^aha-bundle-send-|^\.aha-bundle-import-/.test(path)), before);
});
