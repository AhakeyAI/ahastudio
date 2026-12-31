import { net } from 'electron';
import { Readable } from 'node:stream';
import type { ForgeFetch } from './forge/forge-http.js';

/**
 * Chromium's network stack, for the system proxy. `net.fetch` does not fit here: followed redirects
 * keep `Authorization` on another origin, and `redirect: 'manual'` rejects instead of returning the 3xx.
 */
export const forgeFetch: ForgeFetch = (url, init) => new Promise((resolve, reject) => {
  const { signal } = init;
  if (signal.aborted) return reject(signal.reason);
  const request = net.request({ url, method: init.method, redirect: 'manual', credentials: 'omit', cache: 'no-store' });
  for (const [name, value] of Object.entries(init.headers)) request.setHeader(name, value);
  let body: Readable | undefined;
  let settled = false;
  const abort = () => {
    request.abort();
    body?.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    reject(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  const release = () => signal.removeEventListener('abort', abort);
  request.on('redirect', (status, _method, location) => {
    settled = true;
    release();
    try {
      resolve(new Response(null, { status, headers: { location } }));
    } catch (error) {
      // Thrown inside an event handler it would take the main process down.
      reject(error);
    }
    // Not following a manual redirect cancels the request.
  });
  request.on('response', response => {
    settled = true;
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      for (const entry of Array.isArray(value) ? value : [value]) headers.append(name, entry);
    }
    body = response as unknown as Readable;
    body.once('close', release).once('end', release).once('error', release);
    const empty = [204, 205, 304].includes(response.statusCode);
    if (empty) body.resume();
    resolve(new Response(empty ? null : Readable.toWeb(body) as ReadableStream, { status: response.statusCode, headers }));
  });
  request.on('error', error => {
    release();
    if (!settled) reject(error);
    else body?.destroy(error);
  });
  request.end(init.body);
});
