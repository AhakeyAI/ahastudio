// Safe loopback binding: avoids WHATWG Fetch / Chromium bad ports when listen(0) picks from a
// wide ephemeral port range (e.g. Windows 1024-15400).
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:net';
import test from 'node:test';
import {
  FETCH_BAD_PORTS,
  findAvailableSafeLoopbackPort,
  isFetchBadPort,
  listenSafeLoopback,
} from '../dist-electron/shared/loopback-port.js';

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

test('FETCH_BAD_PORTS matches Node fetch() bad-port rejections for all ports >= 1024', async () => {
  const highBadPorts = [...FETCH_BAD_PORTS].filter((port) => port >= 1024);
  assert.ok(highBadPorts.length >= 18, `expected >= 18 high bad ports, got ${highBadPorts.length}`);
  for (const port of highBadPorts) {
    assert.equal(isFetchBadPort(port), true, `${port} must be marked bad`);
    // RFC 2606 `.invalid` is never routable; Fetch checks bad ports before any DNS/TCP activity.
    await assert.rejects(
      fetch(`http://localhost.invalid:${port}/`),
      (error) => error?.cause?.message === 'bad port' || /bad port/i.test(String(error?.message ?? '')),
      `Node fetch() should reject port ${port} as bad port`,
    );
  }
  assert.equal(isFetchBadPort(6001), false);
  assert.equal(isFetchBadPort(10081), false);
});

test('listenSafeLoopback retries past consecutive bad ports, avoids reuse and releases placeholders', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  t.after(() => closeServer(server));

  const seen = [];
  const rejected = [];
  const port = await listenSafeLoopback(server, {
    maxAttempts: 16,
    isBadPort: (candidate) => {
      seen.push(candidate);
      if (rejected.length < 5) {
        rejected.push(candidate);
        return true;
      }
      return isFetchBadPort(candidate);
    },
  });

  assert.equal(rejected.length, 5, 'simulated a 5-port contiguous bad range (like 6665-6669)');
  assert.equal(new Set(seen).size, seen.length, 'placeholders prevented any rejected port from being reassigned');
  assert.equal(isFetchBadPort(port), false);

  // The bound HTTP server actually answers real Node fetch() requests.
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');

  // Every placeholder socket created for rejected ports was cleanly closed in finally.
  for (const releasedPort of rejected) {
    const probe = createServer();
    try {
      await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(releasedPort, '127.0.0.1', resolve);
      });
    } finally {
      await closeServer(probe);
    }
  }
});

test('listenSafeLoopback respects explicit non-zero ports and fails cleanly when attempts are exhausted', async (t) => {
  const freePort = await findAvailableSafeLoopbackPort();
  assert.equal(isFetchBadPort(freePort), false);

  // Explicit port is bound directly without invoking the bad-port predicate.
  const explicit = createServer();
  t.after(() => closeServer(explicit));
  let predicateCalls = 0;
  const bound = await listenSafeLoopback(explicit, {
    port: freePort,
    isBadPort: () => {
      predicateCalls += 1;
      return true;
    },
  });
  assert.equal(bound, freePort);
  assert.equal(predicateCalls, 0);

  // Exhausting maxAttempts throws cleanly and leaves the server closed.
  const doomed = createServer();
  t.after(() => closeServer(doomed));
  const attempted = [];
  await assert.rejects(
    listenSafeLoopback(doomed, {
      maxAttempts: 3,
      isBadPort: (candidate) => {
        attempted.push(candidate);
        return true;
      },
    }),
    /Failed to bind a safe loopback port after 3 attempts/,
  );
  assert.equal(attempted.length, 3);
  assert.equal(doomed.listening, false);
});
