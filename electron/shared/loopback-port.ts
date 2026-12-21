import { createServer, type AddressInfo, type Server } from 'node:net';

/**
 * WHATWG Fetch Standard "bad ports" (https://fetch.spec.whatwg.org/#port-blocking), also blocked
 * by Node's built-in `fetch()` (Undici) and Chromium (`ERR_UNSAFE_PORT`). On Windows machines
 * whose dynamic TCP port range starts at 1024 (e.g. 1024-15400), `server.listen(0)` can land on
 * ports such as 6000, 6665-6669 or 10080 and cause loopback `fetch()` calls to fail with
 * `bad port`.
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

export function isFetchBadPort(port: number): boolean {
  return FETCH_BAD_PORTS.has(port);
}

export interface ListenSafeLoopbackOptions {
  /** Requested port; `0` picks an OS ephemeral port and retries away from bad ports. */
  port?: number;
  host?: string;
  /** Maximum ephemeral-bind retries when the OS hands out consecutive bad ports (e.g. 6665-6669). */
  maxAttempts?: number;
  /** Override for deterministic unit tests. Defaults to `isFetchBadPort`. */
  isBadPort?: (port: number) => boolean;
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function listenOnce(server: Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address() as AddressInfo | string | null;
      if (!address || typeof address === 'string' || typeof address.port !== 'number') {
        void closeServer(server).finally(() => reject(new Error('Failed to acquire loopback port')));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function holdPort(port: number, host: string): Promise<Server | null> {
  const placeholder = createServer();
  try {
    await listenOnce(placeholder, port, host);
    return placeholder;
  } catch {
    await closeServer(placeholder);
    return null;
  }
}

/**
 * Binds `server` on loopback (`127.0.0.1` by default). When `port` is `0`, retries if the OS
 * assigns a WHATWG Fetch / Chromium bad port while temporarily holding rejected ports so the OS
 * cannot hand the same port straight back. Explicit non-zero ports are bound as requested.
 */
export async function listenSafeLoopback(
  server: Server,
  options: ListenSafeLoopbackOptions = {},
): Promise<number> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 32));
  const isBadPort = options.isBadPort ?? isFetchBadPort;

  if (port !== 0) {
    return listenOnce(server, port, host);
  }

  const held: Server[] = [];
  const rejected: number[] = [];
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const boundPort = await listenOnce(server, 0, host);
      if (!isBadPort(boundPort)) return boundPort;
      rejected.push(boundPort);
      await closeServer(server);
      const placeholder = await holdPort(boundPort, host);
      if (placeholder) held.push(placeholder);
    }
    throw new Error(
      `Failed to bind a safe loopback port after ${maxAttempts} attempts (rejected: ${rejected.join(', ')})`,
    );
  } finally {
    await Promise.all(held.map((placeholder) => closeServer(placeholder)));
  }
}

/** Reserves and releases a free loopback port outside the WHATWG Fetch bad-port list. */
export async function findAvailableSafeLoopbackPort(
  options: Omit<ListenSafeLoopbackOptions, 'port'> = {},
): Promise<number> {
  const probe = createServer();
  try {
    return await listenSafeLoopback(probe, { ...options, port: 0 });
  } finally {
    await closeServer(probe);
  }
}
