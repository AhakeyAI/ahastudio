import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { once } from 'node:events';
import type { WorkspaceSnapshotManager } from '../snapshots/snapshot-manager.js';

const types = new Map(
  Object.entries({
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    js: 'text/javascript',
    mjs: 'text/javascript',
    css: 'text/css',
    json: 'application/json',
    wasm: 'application/wasm',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    ico: 'image/x-icon',
    avif: 'image/avif',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    txt: 'text/plain',
    mp4: 'video/mp4',
    mp3: 'audio/mpeg',
  }),
);

// Each version owns an origin. The key is added by its private Electron session, never by page JS.
export async function serveSnapshot(
  manager: WorkspaceSnapshotManager,
  workspace: string,
  snapshotId: string,
  entry: string,
) {
  return serveStatic(entry, (path) => manager.readSnapshotBuffer(workspace, snapshotId, path));
}

export function requestPath(raw: string) {
  if (/%(?:2f|5c|00)/i.test(raw)) throw Error();
  let path = decodeURIComponent(raw);
  if (!path.startsWith('/') || /[\\\x00-\x1f]/.test(path)) throw Error();
  if (path.endsWith('/')) path += 'index.html';
  path = path.slice(1);
  if (path.split('/').some((s) => !s || s === '.' || s === '..')) throw Error();
  return path;
}

export async function serveStatic(entry: string, read: (path: string) => Promise<Buffer>) {
  await read(entry);
  const accessKey = randomUUID();
  let host = '';
  const server = createServer(async (req, res) => {
    const reject = (status: number) => res.writeHead(status).end();
    if (!host || req.headers.host !== host || req.headers['x-aha-preview'] !== accessKey) return reject(403);
    if (!['GET', 'HEAD'].includes(req.method ?? '')) return reject(405);
    try {
      const path = requestPath((req.url ?? '').split('?')[0]);
      const mime = types.get(extname(path).slice(1).toLowerCase());
      if (!mime) return reject(404);
      const bytes = await read(path);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; worker-src 'none'",
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      reject(404);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('无法启动预览');
  }
  host = '127.0.0.1:' + address.port;
  return {
    accessKey,
    url: 'http://' + host + '/' + entry.split('/').map(encodeURIComponent).join('/'),
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
