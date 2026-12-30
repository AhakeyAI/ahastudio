import { parentPort, workerData } from 'node:worker_threads';
import { lstatSync, readdirSync, statfsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { connect } from './kernel.js';
import { describeError } from './errors.js';
import { file, type Kind } from './files.js';
import { Sources } from './search-sources.js';
import { Gap, SearchIndex } from './search-index.js';
import type { SearchCommand, SearchOptions } from './search-client.js';

const port = parentPort!;
const { root, profile, secrets, reserveBytes = 256 * 1024 * 1024, reconcileMs = 60_000 } = workerData as SearchOptions;
const runtime = connect(file(root, 'runtime'), 'read');
const app = connect(file(root, 'app-state'), 'read');
const sources = new Sources(root, runtime, app, secrets);
const index = new SearchIndex(sources, profile);
const watchers = new Map<string, FSWatcher>();
let dirty = true, lastFiles = 0, rebuilds = 0, reset = false, closing = false, suspended = false;
let warning = '', ready = false;
let active: Promise<void> | undefined;
let rerun = false;
const lowSpace = '可用空间不足，已暂停索引。请清理缓存或释放磁盘空间。';
const unsaved = '写入失败，部分记录尚未保存，索引已暂停。请检查磁盘空间和写入权限。';

function available() {
  const stat = statfsSync(root);
  return stat.bavail * stat.bsize;
}

function budget() {
  if (closing) throw new Error('closed');
  if (suspended) throw new Error(unsaved);
  if (available() < reserveBytes) throw new Error(lowSpace);
}

function watchFiles() {
  for (const dir of ['memory','shared-space']) {
    const path = join(root, dir);
    if (watchers.has(path) || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    try {
      const watcher = watch(path, { recursive: true }, () => { dirty = true; });
      watchers.set(path, watcher);
      watcher.on('error', (error) => {
        // Drop the broken watcher and fall back to hash reconciliation; report it to the host log.
        try { watcher.close(); } catch { /* already closed */ }
        watchers.delete(path);
        dirty = true;
        if (!closing) port.postMessage({ log: { level: 'warn', message: `search watcher for ${dir} failed and was closed`, detail: describeError(error) } });
      });
    } catch { /* Hash reconciliation also covers unavailable watchers. */ }
  }
}

function high(kind: Kind) {
  const db = kind === 'runtime' ? runtime : app;
  const n = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='search_changes'").get()?.seq ?? 0;
  if (!Number.isSafeInteger(n)) throw new Error('invalid sequence');
  return Number(n);
}

async function consume(kind: Kind) {
  const db = kind === 'runtime' ? runtime : app;
  const target = high(kind);
  let seq = index.state()[kind];
  if (seq > target) throw new Gap();
  while (seq < target) {
    budget();
    const rows = db.prepare('SELECT seq,key FROM search_changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT 256').all(seq,target);
    if (!rows.length) throw new Gap();
    for (const row of rows) {
      if (row.seq !== seq + 1) throw new Gap();
      seq++;
    }
    if (kind === 'runtime') {
      const keys = rows.map(r => {
        const key = String(r.key);
        if (!key.startsWith('["text",')) return key;
        const [,session,turn,id] = JSON.parse(key);
        return JSON.stringify(id ? ['message',session,turn,id] : ['prompt',session,turn]);
      });
      index.batch(keys, { kind, seq });
    } else {
      dirty = true;
      // Advance the app watermark only after the corresponding Markdown has been checked.
    }
    await yieldTurn();
  }
  return seq;
}

async function refresh(force: boolean) {
  budget();
  watchFiles();
  index.open(force);
  if (index.state().runtime < 0) {
    ready = false;
    rebuilds++;
    const start = high('runtime');
    for (const page of sources.pages()) {
      budget();
      index.batch(page);
      await yieldTurn();
    }
    dirty = true;
    index.save(start, high('app-state'));
  }
  const seq = await consume('runtime');
  const filesSeq = await consume('app-state');
  if (dirty || Date.now() - lastFiles >= reconcileMs) {
    dirty = false;
    const keys = Array.from(new Set([...sources.files(), ...index.files()]));
    for (let i = 0; i < keys.length; i += 16) {
      budget();
      index.batch(keys.slice(i, i + 16));
      await yieldTurn();
    }
    lastFiles = Date.now();
    index.save(seq, filesSeq);
  }
  if (suspended) throw new Error(unsaved);
  warning = '';
  ready = !reset;
}

// Coalesce background wakeups, but never lose a resume or secret change mid-pass.
async function drainMaintenance() {
  do {
    rerun = false;
    const force = reset;
    reset = false;
    if (force) ready = false;
    try {
      try {
        await refresh(force);
      } catch (err) {
        if (!(err instanceof Gap) && describeError(err).code !== 'CORRUPT') throw err;
        ready = false;
        await refresh(true);
      }
    } catch (err) {
      if (!index.isOpen) ready = false;
      if (force) reset = true;
      dirty = true;
      const message = err instanceof Error ? err.message : '';
      warning = [lowSpace, unsaved].includes(message) ? message : '搜索索引暂不可用，请检查存储权限和文件占用后重试。';
    }
  } while (rerun && !closing);
}

function maintain() {
  return active ??= drainMaintenance().finally(() => { active = undefined; });
}

function size(path: string): number {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let names: string[];
  try { names = readdirSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  return names.reduce((n, name) => n + size(join(path, name)), 0);
}

function status() {
  const bytes = (name: string) => size(join(root, name));
  return {
    app: bytes('app-state.db'), runtime: bytes('runtime.db'), search: bytes('search.db'),
    wal: ['app-state','runtime','search'].reduce((n, name) => n + bytes(name + '.db-wal'), 0),
    memory: bytes('memory'), shared: bytes('shared-space'), attachments: bytes('attachments'),
    caches: bytes('caches'), backups: bytes('backups'), free: available(),
    ready, rebuilding: !ready && !!active, rebuilds, warning: suspended ? unsaved : warning,
  };
}

const timer = setInterval(() => { if (!closing) void maintain(); }, 750);
void maintain();
async function execute(cmd: SearchCommand) {
  switch (cmd.type) {
    case 'status': return status();
    case 'pause':
      suspended = cmd.value;
      if (suspended) warning = unsaved;
      else {
        if (warning === unsaved) warning = '';
        rerun = true;
        void maintain();
      }
      return;
    case 'secrets':
      sources.secrets = [...new Set([...sources.secrets, ...cmd.value])];
      reset = true;
      ready = false;
      rerun = true;
      void maintain();
      return;
    case 'sync':
    case 'rebuild':
      // Several callers can wake on the same promise. Recheck ownership after every
      // await so each explicit request starts and awaits its own pass.
      while (active) await active;
      if (closing) throw new Error('closed');
      if (cmd.type === 'rebuild') reset = true;
      dirty = true;
      await maintain();
      if (warning || !ready || closing) throw new Error(warning || 'closed');
      return status();
    case 'query':
      if (Atomics.load(cmd.cancel, 0)) throw new Error('cancelled');
      if (!ready) throw new Error(warning || '索引正在建立，请稍后重试。');
      try { return index.query(cmd.text, cmd.cancel, cmd.scope); }
      catch (e) {
        if (describeError(e).code === 'CORRUPT') { ready = false; reset = true; }
        throw e;
      }
    case 'close':
      closing = true;
      clearInterval(timer);
      for (const watcher of watchers.values()) {
        try { watcher.close(); } catch { /* Continue draining other handles. */ }
      }
      await active;
      for (const handle of [index, runtime, app, port]) {
        try { handle.close(); } catch { /* A failed close must not strand the other connections. */ }
      }
      return;
  }
}

port.on('message', async ({ id, cmd, sent }: { id: number; cmd: SearchCommand; sent: number }) => {
  const waitMs = performance.now() - sent;
  try {
    const value = await execute(cmd);
    if (!closing) port.postMessage({ id, value, waitMs });
  } catch (err) {
    const msg = (err as Error).message;
    const error = [warning, 'cancelled','索引正在建立，请稍后重试。'].includes(msg) ? msg : '检索失败，请检查索引状态。';
    if (!closing) port.postMessage({ id, error });
  }
});
