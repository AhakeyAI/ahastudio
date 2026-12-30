import { GITHUB_HOST, type ForgeRepoRef } from './forge-types.js';

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

function repoRef(rawHost: string, rawPath: string): ForgeRepoRef | null {
  let host = rawHost.toLowerCase();
  // GitHub's documented SSH-over-HTTPS endpoint and its www alias name the same host.
  if (host === 'www.github.com' || host === 'ssh.github.com' || host === 'ssh.github.com:443') host = GITHUB_HOST;
  const segments = rawPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (!HOST.test(host) || segments.length < 2) return null;
  if (segments.some(segment => !SEGMENT.test(segment) || segment === '.' || segment === '..')) return null;
  if (host === GITHUB_HOST && segments.length !== 2) return null;
  return { host, path: segments.join('/') };
}

/** Reads host and repository from a Git remote URL. User names, passwords, queries and fragments are dropped. */
export function parseForgeRemote(input: string): ForgeRepoRef | null {
  const text = input.trim();
  if (!text || text.length > 2048 || /[\s\0]/.test(text)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { return null; }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
    // An SSH port says nothing about the web host.
    return repoRef(url.protocol.startsWith('http') ? url.host : url.hostname, url.pathname);
  }
  // scp form: [user@]host:path. One letter before the colon is a Windows drive.
  const scp = /^(?:[^@/\\]+@)?([^:/\\@]{2,}):(?!\/\/)([^\\]+)$/.exec(text);
  return scp ? repoRef(scp[1], scp[2]) : null;
}

export const isSupportedForgeHost = (host: string) => host === GITHUB_HOST;
