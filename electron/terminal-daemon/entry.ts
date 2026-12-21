import './emulation/xterm-env-polyfill.js';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { warmWindowsConptyOnce } from './windows-conpty-warmup.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, chmod, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PtyHost } from '../pty-host.js';
import { TerminalSessions } from '../terminal-sessions.js';
import { PROTOCOL_VERSION, CAPABILITIES, receive, requestSchema, send, type Descriptor, type DaemonEvent, type Request } from './protocol.js';
import { endpointFor, atomicJson, restrictPipeAccess } from './storage.js';
import { CrashBreadcrumbs } from '../diagnostics/crash-breadcrumbs.js';
import { installProcessGuards } from '../diagnostics/process-guards.js';
import { LOG_FILES, RuntimeLogger, mirrorConsole, setRuntimeLogger, type LoggerLike } from '../diagnostics/runtime-logger.js';

// Skip stale Unix socket nodes without unlinking a concurrent launcher's listener.
async function bindEndpoint(server: Server, base: string): Promise<{ endpoint: string; stalePaths: string[] }> {
  const stalePaths: string[] = [];
  for (let slot = 0; ; slot++) {
    const path = slot ? `${base}.${slot}` : base;
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = () => { server.off('error', onError); resolve(); };
        const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ path, readableAll: false, writableAll: false });
      });
      return { endpoint: path, stalePaths };
    } catch (error) {
      if (process.platform === 'win32' || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      const stale = await new Promise<boolean>((resolve, reject) => {
        const probe = createConnection(path);
        probe.once('connect', () => { probe.destroy(); resolve(false); });
        probe.once('error', err => {
          if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve(true);
          else reject(err);
        });
      });
      if (!stale) throw error;
      stalePaths.push(path);
    }
  }
}

/**
 * Where the daemon writes its rolling log: `<runtime>/logs` next to `<runtime>/terminal-daemon`
 * (ADR-01 keeps every per-run file under runtime/); `AHA_TERMINAL_DAEMON_LOG_DIR` overrides it.
 */
export function daemonLogDir(dataDir: string, env: Record<string, string | undefined> = process.env): string {
  if (env.AHA_TERMINAL_DAEMON_LOG_DIR) return resolve(env.AHA_TERMINAL_DAEMON_LOG_DIR);
  const dir = resolve(dataDir);
  return basename(dir) === 'terminal-daemon' ? join(dirname(dir), 'logs') : join(dir, 'logs');
}

export async function startTerminalDaemon(dataDir: string, secureEndpoint = restrictPipeAccess, log?: LoggerLike) {
  dataDir = resolve(dataDir);
  const token = await readFile(join(dataDir, 'credential'), 'utf8');
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid local credential');
  const descriptor: Descriptor = { schemaVersion: 1, protocolVersion: PROTOCOL_VERSION,
    instanceId: randomUUID(), pid: process.pid, startedAt: new Date().toISOString(), endpoint: endpointFor(dataDir) };
  type Peer = { socket: Socket; authenticated: boolean; attached: Set<string> };
  const peers = new Set<Peer>();
  const controllers = new Map<string, { peer: Peer; generation: number }>();
  let generation = 0;
  const requests = new Map<string, { digest: string; terminalId: string; operation: Promise<unknown> }>();
  const stopping = new Map<string, Promise<unknown>>();
  const closedTerminalIds = new Set<string>();
  let metadata = Promise.resolve();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let ready = false;
  const broadcast = (event: DaemonEvent) => {
    for (const peer of peers) if (peer.authenticated && peer.attached.has(event.terminalId)) send(peer.socket, event);
  };
  const sessions = new TerminalSessions(new PtyHost(), {
    data: e => broadcast({ event: 'output', terminalId: e.ptyId, data: e.data, sequence: e.sequence }),
    exit: e => { broadcast({ event: 'exit', terminalId: e.ptyId, exitCode: e.exitCode }); void persist(); idle(); },
  });
  function persist() {
    const records = sessions.list();
    // Report this write's failure, but let a later operation retry the disk.
    metadata = metadata.catch(() => {}).then(() => atomicJson(dataDir, 'sessions.json', { schemaVersion: 1, instanceId: descriptor.instanceId, records }));
    // A disk failure must not become an unhandled rejection or silently certify a write.
    metadata.catch(() => {});
    return metadata;
  }
  function idle() {
    clearTimeout(idleTimer);
    if (ready && !sessions.list().some(s => !s.exited || s.terminationError) && ![...peers].some(p => p.authenticated)) {
      idleTimer = setTimeout(() => { server.close(); }, 1500);
    }
  }
  async function handle(peer: Peer, request: Request): Promise<unknown> {
    if (!peer.authenticated) {
      if (request.op !== 'hello' || request.instanceId !== descriptor.instanceId ||
        !timingSafeEqual(Buffer.from(request.token), Buffer.from(token))) throw new Error('Terminal authentication failed');
      peer.authenticated = true; clearTimeout(idleTimer);
      return { ...descriptor, capabilities: CAPABILITIES };
    }
    switch (request.op) {
      case 'hello': throw new Error('Already authenticated');
      case 'inventory': return sessions.list();
      case 'spawn': {
        const digest = createHash('sha256').update(JSON.stringify(request.launch)).digest('hex');
        const previous = requests.get(request.requestId);
        if (previous) {
          if (previous.digest !== digest) throw new Error('requestId reused with different launch parameters');
          await previous.operation;
          return sessions.get(previous.terminalId);
        }
        const records = sessions.list();
        if (records.length >= 128) {
          const expired = [...closedTerminalIds].find(id => !stopping.has(id))
            ?? records.find(record => record.exited && !record.terminationError && !stopping.has(record.terminalId))?.terminalId;
          if (!expired || !sessions.forgetExited(expired)) {
            throw new Error('Daemon session capacity reached');
          }
          closedTerminalIds.delete(expired);
          controllers.delete(expired);
          for (const p of peers) p.attached.delete(expired);
          for (const [id, request] of requests) {
            if (request.terminalId === expired) requests.delete(id);
          }
        }
        if (requests.size >= 4096) throw new Error('Daemon request capacity reached');
        if (sessions.get(request.launch.terminalId)) throw new Error('terminalId already exists; attach instead');
        if (!isAbsolute(request.launch.file) || !isAbsolute(request.launch.cwd)) throw new Error('Absolute executable and cwd required');
        const { terminalId, label, ...options } = request.launch;
        // Electron's own runtime switches must not leak into manual commands.
        delete options.env.ELECTRON_RUN_AS_NODE; delete options.env.ELECTRON_NO_ASAR;
        sessions.create(terminalId, options, label);
        clearTimeout(idleTimer);
        const operation = sessions.ready(terminalId).then(async result => { await persist(); return result; });
        requests.set(request.requestId, { digest, terminalId, operation });
        return await operation;
      }
      case 'attach': {
        const snapshot = sessions.get(request.terminalId);
        if (!snapshot) throw new Error('Unknown terminal');
        peer.attached.add(request.terminalId);
        const lease = request.control ? ++generation : 0;
        if (request.control) controllers.set(request.terminalId, { peer, generation: lease });
        // Carries a size-bounded screen snapshot plus the sequence to resume live output from.
        return { ...snapshot, generation: lease };
      }
      case 'detach': {
        peer.attached.delete(request.terminalId);
        if (controllers.get(request.terminalId)?.peer === peer) controllers.delete(request.terminalId);
        return { ok: true };
      }
      default: {
        const lease = controllers.get(request.terminalId);
        if (lease?.peer !== peer || lease.generation !== request.generation) throw new Error('Stale terminal controller');
        if (request.op === 'input') {
          const result = sessions.input(request.terminalId, request.data);
          if (!result.ok) throw new Error(result.error ?? 'Terminal input failed');
          return result;
        }
        if (request.op === 'resize') {
          const result = sessions.resize(request.terminalId, request.rows, request.cols);
          if (!result.ok) throw new Error('Terminal resize failed');
          await persist(); return result;
        }
        let operation = stopping.get(request.terminalId);
        if (!operation) {
          operation = sessions.terminate(request.terminalId)
            .then(snapshot => {
              closedTerminalIds.add(request.terminalId);
              return snapshot;
            })
            .finally(() => stopping.delete(request.terminalId));
          stopping.set(request.terminalId, operation);
        }
        try { return await operation; }
        finally { await persist(); idle(); }
      }
    }
  }
  const server = createServer(socket => {
    if (peers.size >= 32 || !ready) { socket.destroy(); return; }
    const peer: Peer = { socket, authenticated: false, attached: new Set() };
    peers.add(peer);
    const authTimer = setTimeout(() => { if (!peer.authenticated) socket.destroy(); }, 3000);
    let queue = Promise.resolve();
    let queued = 0;
    receive(socket, frame => {
      const parsed = requestSchema.safeParse(frame);
      if (!parsed.success || ++queued > 128) { socket.destroy(); return; }
      const request = parsed.data;
      queue = queue.then(async () => {
        if (socket.destroyed) return;
        try { send(socket, { id: request.id, ok: true, result: await handle(peer, request) }); }
        catch (error) {
          send(socket, { id: request.id, ok: false, error: error instanceof Error ? error.message : 'Terminal operation failed' });
          if (!peer.authenticated) socket.end();
        }
      }).finally(() => { queued--; });
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(authTimer); peers.delete(peer);
      for (const [id, lease] of controllers) if (lease.peer === peer) controllers.delete(id);
      idle();
    });
  });
  // Only the successful binder writes discovery. No PID-based stale lock stealing.
  const bound = await bindEndpoint(server, descriptor.endpoint);
  descriptor.endpoint = bound.endpoint;
  // This process now owns the endpoint; clear any stale discovery record from a prior exited daemon
  // before running ACL setup so polling clients wait instead of dialing a pre-ready pipe.
  await unlink(join(dataDir, 'daemon.json')).catch(() => {});
  try {
    if (process.platform !== 'win32') await chmod(descriptor.endpoint, 0o600);
    await secureEndpoint(descriptor.endpoint);
    await persist();
    ready = true;
    await atomicJson(dataDir, 'daemon.json', descriptor);
  } catch (error) {
    ready = false;
    server.close();
    if (process.platform !== 'win32') await unlink(descriptor.endpoint).catch(() => {});
    throw error;
  }
  idle();
  const stopWarmup = warmWindowsConptyOnce();
  let finalizing: Promise<void> | undefined;
  const finalize = (reason: string) => {
    if (finalizing) return finalizing;
    stopWarmup();
    // node-pty's Windows conout workers can outlive a naturally closed socket.
    // No live terminals or clients remain; flush metadata and release the host
    // process (and its native handles/threads) rather than leave an empty daemon.
    finalizing = Promise.allSettled([
      metadata,
      ...(process.platform !== 'win32'
        ? [descriptor.endpoint, ...bound.stalePaths].map(path => unlink(path).catch(() => {}))
        : []),
      unlink(join(dataDir, 'daemon.json')).catch(() => {}),
    ]).then(async ([metaResult]) => {
      const code = metaResult.status === 'fulfilled' ? 0 : 1;
      log?.info('terminal-daemon', `exiting (${reason}), code ${code}`);
      if (log instanceof RuntimeLogger) {
        await Promise.race([
          log.flush(),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref()),
        ]);
        log.flushSync();
      }
      process.exit(code);
    });
    return finalizing;
  };
  // The idle timer closes the server too; a signal shutdown records its own reason first.
  let closeReason = 'idle';
  server.on('close', () => { void finalize(closeReason); });
  /** Signal shutdown: refuse new peers, persist the session list, drop clients, then clean discovery and exit. */
  const shutdown = (reason: string) => {
    if (!ready && finalizing) return finalizing;
    log?.warn('terminal-daemon', `shutting down on ${reason}`, { sessions: sessions.list().length, peers: peers.size });
    ready = false;
    clearTimeout(idleTimer);
    void persist();
    for (const peer of peers) peer.socket.destroy();
    closeReason = reason;
    server.close();
    // 'close' waits for every connection; never let a stuck socket keep a signalled daemon alive.
    setTimeout(() => { void finalize(`${reason} (forced)`); }, 3_000).unref();
    return finalizing ?? Promise.resolve();
  };
  return { descriptor, server, shutdown };
}

// This file is a standalone Electron Node-mode entry, never imported by main.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2]) {
  const dataDir = process.argv[2];
  const logDir = daemonLogDir(dataDir);
  const log = new RuntimeLogger({ dir: logDir, fileName: LOG_FILES.terminalDaemon });
  setRuntimeLogger(log);
  // PtyHost / TerminalSessions report through console.warn / console.error.
  mirrorConsole(log);
  // Its own trail file: two processes rotating one file would race.
  const breadcrumbs = new CrashBreadcrumbs({ file: join(logDir, 'crash-breadcrumbs.terminal-daemon.jsonl'), process: 'terminal-daemon' });
  // A PTY read on a closed pseudo-terminal (EIO) or a write to a gone client (EPIPE) is routine here.
  installProcessGuards({
    processName: 'terminal-daemon', logger: log, breadcrumbs,
    exit: (code) => { log.flushSync(); process.exit(code); },
  });
  let shutdown: ((reason: string) => Promise<void>) | undefined;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shutdown) void shutdown(signal);
      else { log.warn('terminal-daemon', `${signal} before startup finished`); log.flushSync(); process.exit(0); }
    });
  }
  startTerminalDaemon(dataDir, restrictPipeAccess, log).then(daemon => {
    shutdown = daemon.shutdown;
    log.info('terminal-daemon', 'started', { pid: process.pid, protocol: PROTOCOL_VERSION });
  }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
      console.error('Terminal daemon startup failed:', error.message);
      log.fatalSync('terminal-daemon', 'startup failed', error);
    }
    process.exit(1);
  });
}
